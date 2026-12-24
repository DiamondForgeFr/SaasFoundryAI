import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { githubContract, stubDeclares } from '../../helpers/board-contract'
import { githubOrigin } from '../../helpers/lines-forge-stub'
import { linesRepo, type LinesRepo } from '../../helpers/lines-git-fixture'

// #1524 (FR-WORKFLOW-11): the fix of a shared blocker goes to the branch of the pull request it blocks, and its ticket is a new one, filed in the milestone
// being prepared. The commands `reference/shared-blocker.md` gives are read from the page and run through the real `workflow-cli.sh` and the real
// `github-pr-cli.sh`, on a real repository, so that the page cannot send a session into a guard it did not name. Only GitHub, the board and the line
// resolver are stood in for.

const execFileP = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const SKILL = path.join(REPO_ROOT, '.claude/skills/sf-workflow')
const CLI = path.join(SKILL, 'workflow-cli.sh')
const PAGE = readFileSync(path.join(SKILL, 'reference/shared-blocker.md'), 'utf8').replace(/\s+/g, ' ')
const TICKET = '1541'
const BRANCH = `fix/${TICKET}-shared-blocker`
const STREAM = { name: 'skylode', label: 'stream:skylode' }

jest.setTimeout(120_000)

/** A command as the page writes it, with its placeholders filled; the program name is left out of the arguments. */
function documented(command: string, values: Record<string, string>): string[] {
  expect(PAGE).toContain(`\`${command}\``)
  return command
    .replace(/<([a-z]+)>/g, (_, key: string) => values[key])
    .split(' ')
    .slice(1)
}

interface Box {
  fixture: LinesRepo
  milestone: (title: string) => void
  /** Puts the checkout on the branch of the fix, cut from `origin/<base>`, with one commit. */
  fixFrom: (base: string) => void
  /** `gh` lists the pull request of the fix, merged into `base`. */
  mergedInto: (base: string) => void
  cli: (args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>
  gh: (args: string[]) => Promise<void>
  ghCalls: () => string[]
  cleanup: () => void
}

function box(): Box {
  const fixture = linesRepo()
  const dir = fixture.dir
  const data = path.join(dir, 'fake-data')
  const toolDir = path.join(dir, '.claude/skills/sf-tool-github-projects')
  const fakeBin = path.join(dir, 'fake-bin')
  for (const folder of [data, toolDir, fakeBin, path.join(dir, 'node_modules/.bin')]) mkdirSync(folder, { recursive: true })
  const script = (file: string, body: string): void => {
    writeFileSync(file, body)
    chmodSync(file, 0o755)
  }

  script(
    path.join(toolDir, 'github-projects-cli.sh'),
    `#!/bin/bash
${stubDeclares(githubContract())}data='${data}'
case "$1" in
  get-labels) echo 'complexity: low'; cat "$data/labels" 2>/dev/null; exit 0 ;;
  milestone)
    [ "$2" = of ] && cat "$data/milestone" 2>/dev/null
    [ "$2" = assign ] && printf '%s\\n' "$4" >"$data/milestone"
    exit 0 ;;
  list-incomplete-children) printf '%s' '[]' ;;
  get-issue-type) printf '%s' '{"name":"sf-story"}' ;;
  update-status) echo "✓ Ticket #$2 → $3" ;;
esac
exit 0
`
  )
  const line = (kind: string, branch: string, title: string | null) => ({
    kind,
    branch,
    where: ['local', 'origin'],
    milestone: title === null ? null : { title, version: title.replace(/^v/, '') }
  })
  writeFileSync(
    path.join(data, 'report.json'),
    JSON.stringify({
      schemaVersion: 1,
      workingBranch: 'develop',
      sources: { milestones: 'read' },
      lines: [line('release', 'rc-1.5.1', 'v1.5.1'), line('working', 'develop', 'v1.6.0'), line('milestone', 'milestone/1.7.0', 'v1.7.0'), line('stream', 'stream/skylode', null)],
      issues: []
    })
  )
  script(path.join(dir, 'node_modules/.bin/saasfoundryai'), `#!/bin/sh\n[ "$1 $2 $3 $4" = "workflow line list --json" ] || exit 64\ncat '${data}/report.json'\n`)
  script(
    path.join(fakeBin, 'gh'),
    `#!/bin/bash
data='${data}'
echo "$*" >>"$data/gh-calls.log"
case "$1 $2" in
  'issue view') echo 'Shared blocker' ;;
  'issue edit') [ "$4" = --add-label ] && printf '%s\\n' "$5" >>"$data/labels" ;;
  'repo view') echo 'FakeOrg/FakeRepo' ;;
  'pr list')
    case " $* " in
      *" --state merged "*) cat "$data/merged.json" 2>/dev/null || echo '[]' ;;
      *) echo '[]' ;;
    esac ;;
  'pr create') echo 'https://github.com/FakeOrg/FakeRepo/pull/900' ;;
  *) exit 1 ;;
esac
exit 0
`
  )
  writeFileSync(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: {
        tool: 'github-projects',
        projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
        lines: { streams: [STREAM] }
      }
    })
  )
  fixture.pushed('rc-1.5.1', 'rc-next', 'milestone/1.7.0', 'stream/skylode', 'master')
  githubOrigin(fixture.repo.git, fixture.repo.originDir)

  const env: NodeJS.ProcessEnv = { ...fixture.env, PWD: dir, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, NO_COLOR: '1' }
  const run = async (file: string, args: string[]) => {
    try {
      const { stdout, stderr } = await execFileP(file, args, { cwd: dir, env })
      return { stdout, stderr, code: 0 }
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; code?: number }
      return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: typeof failure.code === 'number' ? failure.code : 1 }
    }
  }
  return {
    fixture,
    milestone: (title) => writeFileSync(path.join(data, 'milestone'), `${title}\n`),
    fixFrom: (base) => {
      fixture.repo.git(['checkout', '-b', BRANCH, `origin/${base}`])
      fixture.repo.commit('fix.txt', 'fix')
    },
    mergedInto: (base) =>
      writeFileSync(
        path.join(data, 'merged.json'),
        JSON.stringify([{ number: 900, headRefName: BRANCH, baseRefName: base, isCrossRepository: false, body: `Resolves #${TICKET}`, mergedAt: '2026-12-24T10:00:00Z' }])
      ),
    cli: (args) => run('/bin/bash', [CLI, ...args]),
    gh: async (args) => {
      expect((await run(path.join(fakeBin, 'gh'), args)).code).toBe(0)
    },
    ghCalls: () => {
      try {
        return readFileSync(path.join(data, 'gh-calls.log'), 'utf8').split('\n').filter(Boolean)
      } catch {
        return []
      }
    },
    cleanup: () => fixture.cleanup()
  }
}

describe('the base of the fix of a shared blocker, through the real guards (#1524)', () => {
  let b: Box
  beforeEach(() => {
    b = box()
    b.milestone('v1.6.0')
  })
  afterEach(() => b.cleanup())

  const baseBranch = async (): Promise<string> => (await b.cli(documented('workflow-cli.sh base-branch <ticket>', { ticket: TICKET }))).stdout.trim()
  const done = () => b.cli(['update-status', TICKET, 'Done'])
  const openPullRequest = (base: string) => b.cli(documented('workflow-cli.sh create-pr <ticket> --draft --base <base>', { ticket: TICKET, base }))

  it.each([
    ['a release line', 'rc-1.5.1', 'v1.5.1'],
    ['a milestone line', 'milestone/1.7.0', 'v1.7.0']
  ])('for %s, puts the ticket in the milestone of the line, without which its merge does not reach Done', async (_what, base, milestone) => {
    b.fixFrom(base)
    // the ticket is filed in the milestone being prepared: its line is not the blocked one, and the Done guard refuses the merge
    expect(await baseBranch()).toBe('develop')
    b.mergedInto(base)
    const refused = await done()
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('no verified merged PR into its line')

    expect((await b.cli(documented('workflow-cli.sh milestone assign <ticket> <milestone>', { ticket: TICKET, milestone }))).code).toBe(0)
    expect(await baseBranch()).toBe(base)

    const opened = await openPullRequest(base)
    expect(opened.stderr).not.toContain('Error')
    expect(opened.code).toBe(0)
    expect(b.ghCalls().find((call) => call.startsWith('pr create'))).toContain(`--base ${base} --draft`)
    const passed = await done()
    expect(passed.code).toBe(0)
  })

  it('for a stream line, adds the label of the stream', async () => {
    b.fixFrom('stream/skylode')
    await b.gh(documented('gh issue edit <ticket> --add-label <label>', { ticket: TICKET, label: STREAM.label }))
    expect(await baseBranch()).toBe('stream/skylode')
    b.mergedInto('stream/skylode')
    expect((await done()).code).toBe(0)
  })

  // the base of a release pull request is the release branch, which neither a delivery pull request nor the Done guard takes
  it('never sends the fix to the release branch: a release pull request is fixed on its own head branch', async () => {
    expect(PAGE).toContain('of a release pull request (into the release branch), its head branch (`gh pr view <n> --json headRefName`).')
    b.fixFrom('rc-1.5.1')
    const refused = await openPullRequest('master')
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('--base master is the release branch')
    expect(b.ghCalls().filter((call) => call.startsWith('pr create'))).toEqual([])
    b.mergedInto('master')
    expect((await done()).code).toBe(2)
  })

  it('stops and asks when the branch is no line the ticket can be in: a release branch with no version', async () => {
    expect(PAGE).toContain('Still another branch: stop and tell the developer.')
    b.fixFrom('rc-next')
    expect(await baseBranch()).toBe('develop')
    b.mergedInto('rc-next')
    expect((await done()).code).toBe(2)
  })
})
