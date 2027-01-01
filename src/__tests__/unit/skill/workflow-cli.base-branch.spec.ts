import { execFile } from 'child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'
import { promisify } from 'util'

import { type BoardContract, declaredContract, githubContract, stubDeclares } from '../../helpers/board-contract'
import { githubOrigin } from '../../helpers/lines-forge-stub'
import { linesRepo, type LinesRepo } from '../../helpers/lines-git-fixture'
import { installWorkflowWithPrStub } from '../../helpers/pr-script-stub'

const execFileP = promisify(execFile)

const BASH = '/bin/bash'

// #1434 (FR-LINES-003) — the branch a ticket starts from and its pull request goes to. The workflow CLI reads what the ticket
// says of itself (its labels, its milestone) from the board adapter, and which lines exist from `sf workflow line list --json`;
// both are scripts here, so that every answer a real one can give is one a test writes. The repository is real: a checkout and a
// bare `origin` whose branches are the lines.

jest.setTimeout(60_000)

interface LineEntry {
  kind: 'release' | 'working' | 'milestone' | 'stream'
  branch: string
  where?: string[]
  milestone?: string | null
}

const lineEntry = (entry: LineEntry, order: number) => ({
  kind: entry.kind,
  branch: entry.branch,
  where: entry.where ?? ['local', 'origin'],
  order,
  confirmed: true,
  milestone: entry.milestone ? { title: entry.milestone, version: entry.milestone.replace(/^v/, ''), dueOn: null } : null,
  stream: null,
  ahead: null,
  behind: null
})

/** What `sf workflow line list --json` prints, as far as the workflow CLI reads it. */
const reportOf = (lines: LineEntry[], overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  workingBranch: 'develop',
  sources: { branches: { remote: 'origin' }, milestones: 'read' },
  lines: lines.map(lineEntry),
  issues: [],
  ...overrides
})

/** The train most tests use: a release line, the working branch on 1.6.0, a milestone line for 1.7.0. */
const TRAIN: LineEntry[] = [
  { kind: 'release', branch: 'rc-1.5.1', milestone: 'v1.5.1' },
  { kind: 'working', branch: 'develop', milestone: 'v1.6.0' },
  { kind: 'milestone', branch: 'milestone/1.7.0', milestone: 'v1.7.0' }
]

interface Box {
  fixture: LinesRepo
  dir: string
  /** Writes the manifest: the workflow block of the project, with `workflow` laid over it. */
  manifest: (workflow?: Record<string, unknown>) => void
  labels: (...names: string[]) => void
  milestone: (title: string) => void
  report: (report: unknown, exitCode?: number) => void
  /** The adapter answers `fail` to this call: `labels`, or `milestone of`. */
  failing: (call: 'labels' | 'milestone of') => void
  /** The project has no SaaSFoundryAI CLI at all. */
  withoutCli: () => void
  /** `gh` lists one merged pull request of the ticket, from `feature/<ticket>-work` into `base`, and no open one (#1435). */
  mergedInto: (ticket: number, base: string) => void
  run: (args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>
  /** What the adapter was asked, in order. */
  toolCalls: () => string[]
  sfCalls: () => string[]
  cleanup: () => void
}

/** `contract`: what the adapter declares (#1503). The GitHub one by default; a tool without milestones declares the required core alone. */
function box(tool = 'github-projects', contract: BoardContract = githubContract()): Box {
  const fixture = linesRepo()
  const dir = fixture.dir
  const data = path.join(dir, 'fake-data')
  mkdirSync(data, { recursive: true })
  const toolDir = path.join(dir, `.claude/skills/sf-tool-${tool}`)
  mkdirSync(toolDir, { recursive: true })
  mkdirSync(path.join(dir, 'node_modules/.bin'), { recursive: true })

  const toolScript = path.join(toolDir, `${tool}-cli.sh`)
  writeFileSync(
    toolScript,
    `#!/bin/bash
${stubDeclares(contract)}data='${data}'
echo "$*" >> "$data/tool-calls.log"
case "$1" in
  get-labels)
    [ -f "$data/fail-labels" ] && { echo "labels: simulated failure" >&2; exit 1; }
    cat "$data/labels" 2>/dev/null
    exit 0
    ;;
  milestone)
    if [ "$2" = "of" ]; then
      [ -f "$data/fail-milestone-of" ] && { echo "Unknown milestone subcommand: of" >&2; exit 1; }
      cat "$data/milestone" 2>/dev/null
      exit 0
    fi
    exit 0
    ;;
  list-incomplete-children) printf '%s' '[]' ;;
  get-issue-type) printf '%s' '{"name":"sf-story"}' ;;
  update-status) echo "✓ Ticket #$2 → $3" ;;
esac
exit 0
`
  )
  chmodSync(toolScript, 0o755)
  // The pull request commands are the code-host script's (#1513): the workflow script routes them to a stub that logs next to the adapter's
  // calls, and creates the pull request as the adapter's did
  const { cli } = installWorkflowWithPrStub(dir, { logPath: path.join(data, 'tool-calls.log'), body: `case "$1" in create-pr) echo "fake create-pr: $*" ;; esac` })
  // The code is on GitHub whoever holds the tickets: origin reads as a repository of github.com, and still fetches from the bare repository of the fixture
  if (tool !== 'github-projects') githubOrigin(fixture.repo.git, fixture.repo.originDir)

  const sfScript = path.join(dir, 'node_modules/.bin/saasfoundryai')
  writeFileSync(
    sfScript,
    `#!/bin/sh
data='${data}'
echo "$*" >> "$data/sf-calls.log"
[ "$1 $2 $3 $4" = "workflow line list --json" ] || exit 64
[ -f "$data/report.json" ] && cat "$data/report.json"
code=0
[ -f "$data/report-exit" ] && code=$(cat "$data/report-exit")
exit "$code"
`
  )
  chmodSync(sfScript, 0o755)

  // `gh` only answers the pull request lists the Done guard reads (none open, the merged ones from a file) and the one `ready-pr`
  // reads to tell whether a release pull request is open into the release branch (#1436): none is open here
  const fakeBin = path.join(dir, 'fake-bin')
  mkdirSync(fakeBin, { recursive: true })
  const ghScript = path.join(fakeBin, 'gh')
  writeFileSync(
    ghScript,
    `#!/bin/bash
data='${data}'
if [ "$1 $2" = "pr list" ]; then
  case " $* " in
    *" --state merged "*) cat "$data/merged.json" 2>/dev/null || echo '[]' ;;
    *) echo '[]' ;;
  esac
  exit 0
fi
exit 1
`
  )
  chmodSync(ghScript, 0o755)

  const read = (file: string): string[] => {
    try {
      return readFileSync(path.join(data, file), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const env: NodeJS.ProcessEnv = { ...fixture.env, PWD: dir, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, NO_COLOR: '1' }

  const result: Box = {
    fixture,
    dir,
    manifest: (workflow = {}) =>
      writeFileSync(
        path.join(dir, '.saasfoundry.json'),
        JSON.stringify({
          workflow: {
            tool,
            projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
            workingBranch: 'develop',
            prTargetBranch: 'develop',
            releaseBranch: 'master',
            branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
            ...workflow
          }
        })
      ),
    labels: (...names) => writeFileSync(path.join(data, 'labels'), names.map((name) => `${name}\n`).join('')),
    milestone: (title) => writeFileSync(path.join(data, 'milestone'), `${title}\n`),
    report: (report, exitCode = 0) => {
      writeFileSync(path.join(data, 'report.json'), typeof report === 'string' ? report : JSON.stringify(report))
      writeFileSync(path.join(data, 'report-exit'), String(exitCode))
    },
    failing: (call) => writeFileSync(path.join(data, call === 'labels' ? 'fail-labels' : 'fail-milestone-of'), ''),
    withoutCli: () => rmSync(sfScript),
    mergedInto: (ticket, base) =>
      writeFileSync(
        path.join(data, 'merged.json'),
        JSON.stringify([{ number: 900, headRefName: `feature/${ticket}-work`, baseRefName: base, isCrossRepository: false, body: '', mergedAt: '2026-09-09T10:00:00Z' }])
      ),
    run: async (args) => {
      try {
        const { stdout, stderr } = await execFileP(BASH, [cli, ...args], { cwd: dir, env })
        return { stdout, stderr, code: 0 }
      } catch (error) {
        const failure = error as { stdout?: string; stderr?: string; code?: number }
        return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: typeof failure.code === 'number' ? failure.code : 1 }
      }
    },
    toolCalls: () => read('tool-calls.log'),
    sfCalls: () => read('sf-calls.log'),
    cleanup: () => fixture.cleanup()
  }
  result.manifest()
  return result
}

const STREAM = { name: 'skylode', label: 'stream: skylode' }

describe('workflow-cli base-branch: the line a ticket starts from (#1434)', () => {
  let b: Box
  beforeEach(() => {
    b = box()
    b.fixture.pushed('rc-1.5.1', 'milestone/1.7.0')
  })
  afterEach(() => b.cleanup())

  describe('a milestone that has a line', () => {
    it('AC-1: a ticket of milestone 1.7.0 branches from milestone/1.7.0 and targets it', async () => {
      b.milestone('v1.7.0')
      b.report(reportOf(TRAIN))

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('milestone/1.7.0\n')
      expect(run.stderr).toContain('is in the milestone v1.7.0, whose line is milestone/1.7.0')
      expect(b.sfCalls()).toEqual(['workflow line list --json'])
    })

    it('a ticket of the milestone of the release line starts from the release line', async () => {
      b.milestone('v1.5.1')
      b.report(reportOf(TRAIN))

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('rc-1.5.1\n')
    })

    it('AC-3: a ticket of the active milestone keeps the working branch', async () => {
      b.milestone('v1.6.0')
      b.report(reportOf(TRAIN))

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain('is in v1.6.0, the active milestone')
    })

    it('a ticket of a milestone that has no line yet keeps the working branch, and says so', async () => {
      b.milestone('v1.9.0')
      b.report(reportOf(TRAIN))

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain('v1.9.0, which has no line')
    })

    it('a ticket that is in no milestone keeps the working branch, and does not ask for the lines', async () => {
      b.report(reportOf(TRAIN))

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain('belongs to no stream and to no milestone')
      expect(b.sfCalls()).toEqual([])
    })

    it('keeps prTargetBranch for the ticket that has no line, as every project without lines does', async () => {
      b.manifest({ prTargetBranch: 'integration' })
      b.milestone('v1.6.0')
      b.report(reportOf(TRAIN))

      expect((await b.run(['base-branch', '1434'])).stdout).toBe('integration\n')
    })

    it('refuses a line that is only in this clone: a pull request needs it on origin', async () => {
      b.fixture.localOnly('milestone/1.8.0')
      b.milestone('v1.8.0')
      b.report(reportOf([...TRAIN, { kind: 'milestone', branch: 'milestone/1.8.0', milestone: 'v1.8.0', where: ['local'] }]))

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('milestone line milestone/1.8.0 is only in this clone')
      expect(run.stderr).toContain('git push -u origin milestone/1.8.0')
    })

    it('takes the report whole when the resolver exits 2 with an error issue', async () => {
      b.milestone('v1.7.0')
      b.report(reportOf(TRAIN, { issues: [{ code: 'pattern-overlap', severity: 'error' }] }), 2)

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('milestone/1.7.0\n')
    })

    it('does not take two lines of one milestone for an answer: the working branch is used', async () => {
      b.milestone('v1.7.0')
      b.report(reportOf([...TRAIN, { kind: 'milestone', branch: 'milestone/1.7.1', milestone: 'v1.7.0' }]))

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('develop\n')
    })
  })

  describe('when the lines cannot be told, the working branch is used and the reason is on stderr', () => {
    it('the project has no SaaSFoundryAI CLI', async () => {
      b.milestone('v1.7.0')
      b.withoutCli()

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain('its line is unknown (no SaaSFoundryAI CLI was found')
    })

    it('the resolver fails', async () => {
      b.milestone('v1.7.0')
      b.report('', 1)

      const run = await b.run(['base-branch', '1434'])

      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain('sf workflow line list failed (exit 1)')
    })

    it.each(['offline', 'unsupported', 'failed'])('the milestones were not read (%s): no line is confirmed', async (source) => {
      b.milestone('v1.7.0')
      b.report(reportOf(TRAIN, { sources: { branches: { remote: 'origin' }, milestones: source } }))

      const run = await b.run(['base-branch', '1434'])

      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain(`the milestones were not read (${source})`)
    })

    it('the report is of a schema this script does not read', async () => {
      b.milestone('v1.7.0')
      b.report(reportOf(TRAIN, { schemaVersion: 2 }))

      const run = await b.run(['base-branch', '1434'])

      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain('schemaVersion 2')
    })

    it('the report is not JSON', async () => {
      b.milestone('v1.7.0')
      b.report('Error: something else answered', 0)

      const run = await b.run(['base-branch', '1434'])

      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain('is not JSON')
    })

    it('the milestone of the ticket cannot be read (an adapter older than this workflow CLI)', async () => {
      b.failing('milestone of')
      b.report(reportOf(TRAIN))

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('develop\n')
      expect(run.stderr).toContain('its milestone could not be read')
      expect(run.stderr).toContain('milestone of')
    })

    it('the labels of the ticket cannot be read', async () => {
      b.failing('labels')
      b.milestone('v1.7.0')
      b.report(reportOf(TRAIN))

      const run = await b.run(['base-branch', '1434'])

      expect(run.stdout).toBe('milestone/1.7.0\n')
      expect(run.stderr).toContain('its labels could not be read')
    })
  })

  describe('a stream', () => {
    beforeEach(() => b.fixture.pushed('stream/skylode', 'stream/vega'))

    it('a ticket with the label of a stream starts from the stream branch', async () => {
      b.manifest({ lines: { streams: [STREAM] } })
      b.labels('complexity: medium', 'stream: skylode')

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('stream/skylode\n')
      expect(run.stderr).toContain('belongs to the stream skylode')
      expect(b.sfCalls()).toEqual([])
    })

    it('reads the label without regard to case and to the spaces around it', async () => {
      b.manifest({ lines: { streams: [STREAM] } })
      b.labels('  Stream: Skylode ')

      expect((await b.run(['base-branch', '1434'])).stdout).toBe('stream/skylode\n')
    })

    it('a ticket of a milestone the stream owns starts from the stream branch', async () => {
      b.manifest({ lines: { streams: [{ ...STREAM, milestones: ['Skylode alpha'] }] } })
      b.milestone('Skylode alpha')
      b.report(reportOf(TRAIN))

      const run = await b.run(['base-branch', '1434'])

      expect(run.stdout).toBe('stream/skylode\n')
    })

    it('the stream wins over the milestone line of its ticket', async () => {
      b.manifest({ lines: { streams: [STREAM] } })
      b.labels('stream: skylode')
      b.milestone('v1.7.0')
      b.report(reportOf(TRAIN))

      expect((await b.run(['base-branch', '1434'])).stdout).toBe('stream/skylode\n')
    })

    it('names the branch of the stream by workflow.branchNaming.stream', async () => {
      b.fixture.pushed('streams/skylode')
      b.manifest({ lines: { streams: [STREAM] }, branchNaming: { stream: 'streams/{name}' } })
      b.labels('stream: skylode')

      expect((await b.run(['base-branch', '1434'])).stdout).toBe('streams/skylode\n')
    })

    it('does not read {description} as the name of the stream: such a pattern is the default one', async () => {
      b.manifest({ lines: { streams: [STREAM] }, branchNaming: { stream: 'wip/{description}' } })
      b.labels('stream: skylode')

      expect((await b.run(['base-branch', '1434'])).stdout).toBe('stream/skylode\n')
    })

    it('refuses a stream whose branch is not on origin, and does not fall back to the working branch', async () => {
      b.manifest({ lines: { streams: [{ name: 'orphan', label: 'stream: orphan' }] } })
      b.labels('stream: orphan')

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('belongs to the stream orphan, whose branch stream/orphan is not on origin')
      expect(run.stderr).toContain('would deliver the stream')
    })

    it('does not take a branch that only ends like the stream for the stream: the match is the whole ref', async () => {
      b.manifest({ lines: { streams: [{ name: 'sky', label: 'stream: sky' }] } })
      b.labels('stream: sky')

      // stream/skylode exists, stream/sky does not
      expect((await b.run(['base-branch', '1434'])).code).toBe(2)
    })

    it('refuses a ticket of two streams: no base can be chosen', async () => {
      b.manifest({ lines: { streams: [STREAM, { name: 'vega', label: 'stream: vega', milestones: ['Vega beta'] }] } })
      b.labels('stream: skylode')
      b.milestone('Vega beta')

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('belongs to several streams (skylode, vega)')
    })

    it('counts a stream once when its label and its milestone both name it', async () => {
      b.manifest({ lines: { streams: [{ ...STREAM, milestones: ['Skylode alpha'] }] } })
      b.labels('stream: skylode')
      b.milestone('Skylode alpha')
      b.report(reportOf(TRAIN))

      expect((await b.run(['base-branch', '1434'])).stdout).toBe('stream/skylode\n')
    })

    it('ignores a declaration the manifest schema refuses (a name that is no branch name)', async () => {
      b.manifest({ lines: { streams: [{ name: 'Sky Lode', label: 'stream: sky' }] } })
      b.labels('stream: sky')

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('develop\n')
    })

    it('goes on, with a warning, when origin cannot be read', async () => {
      b.manifest({ lines: { streams: [STREAM] } })
      b.labels('stream: skylode')
      b.fixture.repo.git(['remote', 'set-url', 'origin', path.join(b.dir, 'no-such-origin.git')])

      const run = await b.run(['base-branch', '1434'])

      expect(run.code).toBe(0)
      expect(run.stdout).toBe('stream/skylode\n')
      expect(run.stderr).toContain('Origin could not be read')
    })

    it('a tool that has no milestones still finds the stream by its label, and asks for no milestone', async () => {
      b.cleanup()
      b = box('linear', declaredContract())
      b.fixture.pushed('stream/skylode')
      b.manifest({ lines: { streams: [{ ...STREAM, milestones: ['Skylode alpha'] }] } })
      b.labels('stream: skylode')

      const run = await b.run(['base-branch', '1434'])

      expect(run.stdout).toBe('stream/skylode\n')
      expect(b.toolCalls()).toEqual(['get-labels 1434'])
    })
  })

  describe('usage', () => {
    it.each([
      ['no ticket', ['base-branch']],
      ['a ticket that is not a number', ['base-branch', 'abc']],
      ['a ticket of zero', ['base-branch', '0']],
      ['an argument too many', ['base-branch', '1434', '1435']]
    ])('refuses %s with its usage, and asks the board nothing', async (_name, args) => {
      const run = await b.run(args)

      expect(run.code).toBe(1)
      expect(run.stderr).toContain('Usage: workflow-cli.sh base-branch <ticket-number>')
      expect(b.toolCalls()).toEqual([])
    })

    it('is in the usage and in the list of commands', async () => {
      expect((await b.run([])).stdout).toContain('base-branch <ticket>')
      const unknown = await b.run(['no-such-command'])
      expect(unknown.stdout + unknown.stderr).toContain('base-branch')
    })

    it('changes nothing: no ticket call but the two reads', async () => {
      b.milestone('v1.7.0')
      b.report(reportOf(TRAIN))

      await b.run(['base-branch', '1434'])

      expect(b.toolCalls()).toEqual(['get-labels 1434', 'milestone of 1434'])
    })
  })
})

describe('workflow-cli create-pr: the pull request goes to the line of its ticket (#1434)', () => {
  let b: Box
  beforeEach(() => {
    b = box()
    b.fixture.pushed('rc-1.5.1', 'milestone/1.7.0', 'stream/skylode')
  })
  afterEach(() => b.cleanup())

  const created = (): string[] => b.toolCalls().filter((call) => call.startsWith('create-pr'))

  it('AC-1: passes the line of milestone 1.7.0 as the base', async () => {
    b.milestone('v1.7.0')
    b.report(reportOf(TRAIN))

    const run = await b.run(['create-pr', '1434', '--draft', '--head', 'feature/1434-line-base-target'])

    expect(run.code).toBe(0)
    expect(created()).toEqual(['create-pr 1434 --draft --head feature/1434-line-base-target --base milestone/1.7.0'])
    expect(run.stderr).toContain('whose line is milestone/1.7.0')
  })

  it('AC-3: adds no base for a ticket of the active milestone, so the adapter targets the working branch', async () => {
    b.milestone('v1.6.0')
    b.report(reportOf(TRAIN))

    const run = await b.run(['create-pr', '1434', '--draft', '--head', 'feature/1434-line-base-target'])

    expect(run.code).toBe(0)
    expect(created()).toEqual(['create-pr 1434 --draft --head feature/1434-line-base-target'])
  })

  it('adds no base for a ticket that is in no milestone, and does not ask for the lines', async () => {
    const run = await b.run(['create-pr', '1434', '--draft'])

    expect(run.code).toBe(0)
    expect(created()).toEqual(['create-pr 1434 --draft'])
    expect(b.sfCalls()).toEqual([])
  })

  it('passes the stream branch as the base of a ticket of a stream', async () => {
    b.manifest({ lines: { streams: [STREAM] } })
    b.labels('stream: skylode')

    await b.run(['create-pr', '1434', '--head', 'feature/1434-work'])

    expect(created()).toEqual(['create-pr 1434 --head feature/1434-work --base stream/skylode'])
  })

  it('opens nothing for a ticket of a stream whose branch is missing', async () => {
    b.manifest({ lines: { streams: [{ name: 'orphan', label: 'stream: orphan' }] } })
    b.labels('stream: orphan')

    const run = await b.run(['create-pr', '1434', '--draft'])

    expect(run.code).toBe(2)
    expect(created()).toEqual([])
    expect(run.stderr).toContain('not on origin')
    expect(run.stderr).toContain('No pull request was created.')
  })

  it('opens nothing for a ticket of a line that is only in this clone', async () => {
    b.fixture.localOnly('milestone/1.8.0')
    b.milestone('v1.8.0')
    b.report(reportOf([...TRAIN, { kind: 'milestone', branch: 'milestone/1.8.0', milestone: 'v1.8.0', where: ['local'] }]))

    const run = await b.run(['create-pr', '1434', '--draft'])

    expect(run.code).toBe(2)
    expect(created()).toEqual([])
  })

  it('goes on to the working branch, with the warning, when the lines cannot be told', async () => {
    b.milestone('v1.7.0')
    b.withoutCli()

    const run = await b.run(['create-pr', '1434', '--draft'])

    expect(run.code).toBe(0)
    expect(created()).toEqual(['create-pr 1434 --draft'])
    expect(run.stderr).toContain('its line is unknown')
  })

  it('leaves the base the caller chose alone, and works out none of its own', async () => {
    b.milestone('v1.7.0')
    b.report(reportOf(TRAIN))

    const run = await b.run(['create-pr', '1434', '--draft', '--base', 'stream/skylode'])

    expect(run.code).toBe(0)
    expect(created()).toEqual(['create-pr 1434 --draft --base stream/skylode'])
    expect(b.sfCalls()).toEqual([])
  })

  // #1524: the fix of a shared blocker goes where the pull request it blocks goes, not on the line of its own ticket
  it('takes the base of the blocked pull request as given, a release branch, whatever line the milestone of the fix is on', async () => {
    b.milestone('v1.7.0')
    b.report(reportOf(TRAIN))

    const run = await b.run(['create-pr', '1434', '--draft', '--base', 'rc-1.5.1'])

    expect(run.code).toBe(0)
    expect(created()).toEqual(['create-pr 1434 --draft --base rc-1.5.1'])
    expect(b.sfCalls()).toEqual([])
  })

  it('never gives a release pull request a line: the release branch is its target, whatever milestone the ticket is in', async () => {
    b.milestone('v1.7.0')
    b.report(reportOf(TRAIN))

    const run = await b.run(['create-pr', '1434', '--draft', '--head', 'rc-1.7.0'])

    expect(run.code).toBe(0)
    expect(created()).toEqual(['create-pr 1434 --draft --head rc-1.7.0'])
    expect(b.sfCalls()).toEqual([])
    expect(b.toolCalls().filter((call) => call.startsWith('milestone'))).toEqual([])
  })

  it('reads the head from the checkout when --head is not given', async () => {
    b.fixture.repo.git(['checkout', 'rc-1.5.1'])
    b.milestone('v1.7.0')
    b.report(reportOf(TRAIN))

    await b.run(['create-pr', '1434'])

    expect(created()).toEqual(['create-pr 1434'])
  })

  it.each(['ready-pr', 'draft-pr', 'local-ci-gate'])('does not touch %s: the pull request of the ticket has its base already', async (command) => {
    b.milestone('v1.7.0')
    b.report(reportOf(TRAIN))

    await b.run([command, '1434'])

    expect(b.toolCalls().filter((call) => call.startsWith(command))).toEqual([`${command} 1434`])
    expect(b.sfCalls()).toEqual([])
  })

  it('is in the usage', async () => {
    expect((await b.run([])).stdout).toContain("Create pull request, against the ticket's line")
  })
})

describe('workflow-cli milestone of (#1434)', () => {
  let b: Box
  beforeEach(() => {
    b = box()
  })
  afterEach(() => b.cleanup())

  it('hands the question to the adapter and prints its answer', async () => {
    b.milestone('v1.7.0')

    const run = await b.run(['milestone', 'of', '1434'])

    expect(run.code).toBe(0)
    expect(run.stdout).toBe('v1.7.0\n')
    expect(b.toolCalls()).toEqual(['milestone of 1434'])
  })

  it('asks for the ticket: no ticket is a usage error and reaches no adapter', async () => {
    const run = await b.run(['milestone', 'of'])

    expect(run.code).toBe(1)
    expect(run.stderr).toContain('Usage: workflow-cli.sh milestone of <ticket>')
    expect(b.toolCalls()).toEqual([])
  })

  it('is in the list of subcommands', async () => {
    const run = await b.run(['milestone', 'help'])

    expect(run.stderr).toContain('of <ticket>')
  })
})

// #1435 — the base a ticket branches from and the line its Done accepts are one answer: whatever `base-branch` prints for a
// ticket, a pull request merged into it delivers the ticket. The two read the ticket the same way and the lines in different
// ways (the resolver, then the manifest alone), so they are run against each other.
describe('workflow-cli: the Done guard accepts the base-branch of the ticket (#1435)', () => {
  let b: Box
  beforeEach(() => {
    b = box()
    b.fixture.pushed('rc-1.5.1', 'milestone/1.7.0', 'stream/skylode')
  })
  afterEach(() => b.cleanup())

  const delivered = async (): Promise<{ base: string; done: { code: number; stderr: string } }> => {
    const base = (await b.run(['base-branch', '42'])).stdout.trim()
    b.mergedInto(42, base)
    return { base, done: await b.run(['update-status', '42', 'Done']) }
  }

  it.each([
    ['a milestone line', 'v1.7.0', 'milestone/1.7.0'],
    ['a release line', 'v1.5.1', 'rc-1.5.1']
  ])('%s', async (_label, milestone, expected) => {
    b.labels('complexity: low')
    b.milestone(milestone)
    b.report(reportOf(TRAIN))

    const { base, done } = await delivered()

    expect(base).toBe(expected)
    expect(done.code).toBe(0)
    expect(done.stderr).toContain(`merged into ${expected}`)
  })

  it.each([
    ['its label', ['complexity: low', 'stream: skylode'], undefined],
    ['its milestone', ['complexity: low'], 'Skylode alpha']
  ])('a stream line, by %s', async (_label, labels, milestone) => {
    b.manifest({ lines: { streams: [{ ...STREAM, milestones: ['Skylode alpha'] }] } })
    b.labels(...labels)
    if (milestone !== undefined) b.milestone(milestone)
    b.report(reportOf(TRAIN))

    const { base, done } = await delivered()

    expect(base).toBe('stream/skylode')
    expect(done.code).toBe(0)
    expect(done.stderr).toContain('the line of the stream skylode')
  })

  it('a stream line named by a custom pattern', async () => {
    b.fixture.pushed('streams/skylode')
    b.manifest({ lines: { streams: [STREAM] }, branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}', stream: 'streams/{name}' } })
    b.labels('complexity: low', 'stream: skylode')
    b.report(reportOf(TRAIN))

    const { base, done } = await delivered()

    expect(base).toBe('streams/skylode')
    expect(done.code).toBe(0)
  })

  it('the delivery branch, for a ticket that has no line', async () => {
    b.labels('complexity: low')
    b.milestone('v1.6.0')
    b.report(reportOf(TRAIN))

    const { base, done } = await delivered()

    expect(base).toBe('develop')
    expect(done.code).toBe(0)
  })
})

// #1503 — the base of a ticket is found from its labels (the stream) and its milestone. An adapter that does not declare `get-labels` was
// asked nothing, and the ticket lost its stream: `base-branch` and `create-pr` answered the working branch with exit 0, and the pull request
// of a stream went to the wrong line. A base that cannot be read is refused, naming the command, as `update-status` does; a read that fails
// (offline) keeps what it did.
describe('workflow-cli: an adapter that does not declare get-labels cannot give the base of a ticket (#1503)', () => {
  let b: Box
  afterEach(() => b.cleanup())

  // `jira` stands for any tool: the contract is the core less get-labels, with the pull request layer and the milestones
  const lacking = (...keep: string[]): Box => {
    b = box('jira', declaredContract({ keep: ['pull-request', ...keep], without: ['get-labels'] }))
    b.fixture.pushed('rc-1.5.1', 'milestone/1.7.0', 'stream/skylode')
    b.manifest({ lines: { streams: [STREAM] } })
    b.milestone('v1.7.0')
    b.report(reportOf(TRAIN))
    return b
  }
  const created = (): string[] => b.toolCalls().filter((call) => call.startsWith('create-pr'))

  it('base-branch exits 2, names get-labels, prints no base and asks the adapter nothing', async () => {
    lacking('milestone')

    const run = await b.run(['base-branch', '1434'])

    expect(run.code).toBe(2)
    expect(run.stdout).toBe('')
    expect(run.stderr).toContain("The 'jira' adapter does not declare 'get-labels'")
    expect(b.toolCalls()).toEqual([])
  })

  it('does not blame `milestone of` when get-labels is what is missing', async () => {
    lacking('milestone')

    const run = await b.run(['base-branch', '1434'])

    expect(run.stderr).not.toContain('milestone of')
  })

  it('create-pr exits 2, names get-labels and creates no pull request, rather than aiming it at the working branch', async () => {
    lacking('milestone')

    const run = await b.run(['create-pr', '1434', '--draft', '--head', 'feature/1434-line-base-target'])

    expect(run.code).toBe(2)
    expect(run.stderr).toContain("does not declare 'get-labels'")
    expect(run.stderr).toContain('No pull request was created')
    expect(created()).toEqual([])
  })

  it('create-pr still goes ahead when the caller chose the base: nothing is read to find it', async () => {
    lacking()

    const run = await b.run(['create-pr', '1434', '--draft', '--base', 'develop', '--head', 'feature/1434-line-base-target'])

    expect(run.code).toBe(0)
    expect(created()).toEqual(['create-pr 1434 --draft --base develop --head feature/1434-line-base-target'])
  })

  it('ready-pr resolves no base, so it is not refused for it', async () => {
    lacking()

    const run = await b.run(['ready-pr', '1434'])

    expect(run.code).toBe(0)
    expect(run.stderr).not.toContain("'get-labels'")
  })

  it('an adapter that declares get-labels and fails to read it keeps what it did: a warning, and the working branch', async () => {
    b = box()
    b.fixture.pushed('rc-1.5.1', 'milestone/1.7.0', 'stream/skylode')
    b.failing('labels')
    b.report(reportOf(TRAIN))

    const run = await b.run(['base-branch', '1434'])

    expect(run.code).toBe(0)
    expect(run.stdout).toBe('develop\n')
    expect(run.stderr).toContain('its labels could not be read')
    expect(run.stderr).not.toContain('milestone of')
  })
})
