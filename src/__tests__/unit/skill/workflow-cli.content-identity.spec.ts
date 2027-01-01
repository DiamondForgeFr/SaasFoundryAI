import { execFile } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { contentLines, type ContentLines } from '../../helpers/content-git-fixture'
import { initPushedRepo, sandboxGitEnv } from '../../helpers/pushed-git-sandbox'

const execFileP = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '../../../..')
// SF_WORKFLOW_CLI_UNDER_TEST runs the spec against another copy of the script (an older one, to see it fail)
const CLI = process.env.SF_WORKFLOW_CLI_UNDER_TEST ?? path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

// Work is recognised by its content (#1441, FR-LINES-010). A rebase or a squash gives the work new commit ids, so these
// tests run the read-only commands of the workflow CLI against real repositories (a checkout and a bare `origin`) in which
// the commits really were rewritten; only `gh` is a shim, answering from files the test writes.

// The GitHub merge date every pull request of these tests carries: before any commit of the sandbox, so that a
// `--since` bound never hides one.
const MERGED_AT = '2000-01-01T00:00:00Z'

interface Sandbox {
  dir: string
  lines: ContentLines
  env: NodeJS.ProcessEnv
  /** What the `gh` shim answers: the pull requests of a state, a diff, the GitHub comparison of a commit. */
  gh: { prs: (state: string, prs: unknown[]) => void; diff: (number: number, text: string) => void; compare: (commit: string, status: string) => void }
  run: (args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string; code: number }>
  cleanup: () => Promise<void>
}

const GH_SHIM = (data: string) => `#!/bin/bash
data='${data}'
case "$1 $2" in
  "pr list")
    state=""
    while [ $# -gt 0 ]; do
      [ "$1" = "--state" ] && state="$2"
      shift
    done
    if [ -f "$data/prs-$state.json" ]; then cat "$data/prs-$state.json"; else printf '[]'; fi
    ;;
  "pr diff")
    if [ -f "$data/pr-$3.diff" ]; then cat "$data/pr-$3.diff"; else exit 1; fi
    ;;
  "repo view") printf 'FakeOrg/fake' ;;
  "api repos/"*)
    case "$2" in
      */compare/*)
        rest="\${2#*/compare/}"
        commit="\${rest%%...*}"
        if [ -f "$data/compare-$commit" ]; then cat "$data/compare-$commit"; else exit 1; fi
        ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 0 ;;
esac
`

async function buildSandbox(firstLine = 'release/1.5'): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-content-'))
  const binDir = path.join(dir, 'bin')
  const data = path.join(dir, 'gh-data')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: {
        tool: 'github-projects',
        projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
      }
    })
  )
  writeFileSync(path.join(binDir, 'gh'), GH_SHIM(data))
  chmodSync(path.join(binDir, 'gh'), 0o755)

  const repo = initPushedRepo(dir, firstLine)
  const lines = contentLines(repo)
  const env = { ...sandboxGitEnv(), PWD: dir, PATH: `${binDir}:${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: 'FakeOrg/fake' }
  return {
    dir,
    lines,
    env,
    gh: {
      prs: (state, prs) => writeFileSync(path.join(data, `prs-${state}.json`), JSON.stringify(prs)),
      diff: (number, text) => writeFileSync(path.join(data, `pr-${number}.diff`), `${text}\n`),
      compare: (commit, status) => writeFileSync(path.join(data, `compare-${commit}`), status)
    },
    run: async (args, options = {}) => {
      try {
        const { stdout, stderr } = await execFileP(BASH, [CLI, ...args], { cwd: options.cwd ?? dir, env: { ...env, ...options.env } })
        return { stdout, stderr, code: 0 }
      } catch (err) {
        const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }
        return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: typeof e.code === 'number' ? e.code : 1 }
      }
    },
    cleanup: async () => {
      repo.cleanup()
      await rm(dir, { recursive: true, force: true })
    }
  }
}

/** A merged pull request as `gh pr list --state merged --json …` prints it. */
function mergedPr(number: number, ticket: number, base: string, mergeCommit: string, extra: Record<string, unknown> = {}) {
  return {
    number,
    headRefName: `feature/${ticket}-add-stuff`,
    baseRefName: base,
    isCrossRepository: false,
    body: `Resolves #${ticket}`,
    closingIssuesReferences: [],
    mergedAt: MERGED_AT,
    mergeCommit: { oid: mergeCommit },
    ...extra
  }
}

describe('sf-workflow CLI — content identity (#1441)', () => {
  let sandbox: Sandbox

  afterEach(async () => {
    if (sandbox) await sandbox.cleanup()
  })

  describe('content-behind <line> <previous>', () => {
    // "<n> commit(s) of <previous> missing from <line> by content (<m> by commit id)"
    const behind = (stdout: string): { content: number; byId: number } => {
      const match = /^(\d+) commit\(s\) of \S+ missing from \S+ by content \((\d+) by commit id\)/.exec(stdout)
      if (!match) throw new Error(`unexpected output: ${stdout}`)
      return { content: Number(match[1]), byId: Number(match[2]) }
    }

    it('counts a hotfix of the line before that was cherry-picked here as present, though its id is not', async () => {
      sandbox = await buildSandbox()
      const { lines } = sandbox
      lines.branchFrom('release/1.6', 'release/1.5')
      lines.commitOn('release/1.6', 'next.txt')
      lines.publish('release/1.6')
      const hotfix = lines.commitOn('release/1.5', 'hotfix.txt')
      lines.publish('release/1.5')

      const before = await sandbox.run(['content-behind', 'release/1.6', 'release/1.5'])
      expect(before.code).toBe(0)
      expect(behind(before.stdout)).toEqual({ content: 1, byId: 1 })

      lines.cherryPick('release/1.6', hotfix)
      lines.publish('release/1.6')
      expect(lines.behindById('release/1.6', 'release/1.5')).toBe(1)
      const after = await sandbox.run(['content-behind', 'release/1.6', 'release/1.5'])
      expect(after.code).toBe(0)
      expect(behind(after.stdout)).toEqual({ content: 0, byId: 1 })
    })

    it('reads a line behind a line before that was rebased only by what is really new, and zero once it is rebased on it', async () => {
      sandbox = await buildSandbox()
      const { lines } = sandbox
      lines.branchFrom('release/1.6', 'release/1.5')
      lines.commitOn('release/1.6', 'next.txt')
      lines.publish('release/1.6')
      // develop moves on, and the line before is rebased onto it: its own commit gets another id
      lines.commitOn('develop', 'dev.txt')
      lines.publish('develop')
      lines.rebase('release/1.5', 'develop')

      const stale = behind((await sandbox.run(['content-behind', 'release/1.6', 'release/1.5'])).stdout)
      expect(stale.byId).toBe(2)
      expect(stale.content).toBe(1)

      // sync rebase: the line is replayed on the line before, and what it already had is dropped
      lines.rebase('release/1.6', 'origin/release/1.5')
      expect(lines.behindById('release/1.6', 'release/1.5')).toBe(0)
      const synced = await sandbox.run(['content-behind', 'release/1.6', 'release/1.5'])
      expect(synced.code).toBe(0)
      expect(behind(synced.stdout)).toEqual({ content: 0, byId: 0 })
    })

    it('reads a rewritten line before, with no new content, as zero behind though every id changed', async () => {
      sandbox = await buildSandbox()
      const { lines } = sandbox
      lines.branchFrom('release/1.6', 'release/1.5')
      lines.commitOn('release/1.6', 'next.txt')
      lines.publish('release/1.6')
      // the line before is reworded: same patches, new ids
      lines.repo.git(['checkout', 'release/1.5'])
      lines.repo.git(['commit', '--amend', '-m', 'chore: work.txt, reworded'])
      lines.publish('release/1.5', true)

      expect(lines.behindById('release/1.6', 'release/1.5')).toBe(1)
      const res = await sandbox.run(['content-behind', 'release/1.6', 'release/1.5'])
      expect(res.code).toBe(0)
      expect(behind(res.stdout)).toEqual({ content: 0, byId: 1 })
    })

    it('reads origin, not the local branch of the same name', async () => {
      sandbox = await buildSandbox()
      const { lines } = sandbox
      lines.branchFrom('release/1.6', 'release/1.5')
      lines.commitOn('release/1.5', 'hotfix.txt')
      // not pushed: origin's release/1.5 has nothing more than release/1.6
      const res = await sandbox.run(['content-behind', 'release/1.6', 'release/1.5'])
      expect(res.code).toBe(0)
      expect(behind(res.stdout).content).toBe(0)
    })

    it('says it cannot tell, and fails, for a branch that exists nowhere', async () => {
      sandbox = await buildSandbox()
      const res = await sandbox.run(['content-behind', 'release/9.9', 'release/1.5'])
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('must both be branches')
    })

    it('prints its usage for a missing argument', async () => {
      sandbox = await buildSandbox()
      const res = await sandbox.run(['content-behind', 'release/1.6'])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('Usage: workflow-cli.sh content-behind <line> <previous>')
    })

    it('changes nothing: no branch moves, nothing is committed', async () => {
      sandbox = await buildSandbox()
      const { lines } = sandbox
      lines.branchFrom('release/1.6', 'release/1.5')
      const head = lines.repo.git(['rev-parse', 'HEAD'])
      const status = lines.repo.git(['status', '--porcelain'])
      await sandbox.run(['content-behind', 'release/1.6', 'release/1.5'])
      expect(lines.repo.git(['rev-parse', 'HEAD'])).toBe(head)
      expect(lines.repo.git(['status', '--porcelain'])).toBe(status)
    })
  })

  describe('work-present <ticket> [<branch>]', () => {
    const FEATURE = 'feature/42-add-stuff'

    /**
     * Ticket #42 is delivered to the line `release/1.6` by pull request #100, merged with `method`. Then `develop` moves
     * on, the line is rebased onto it and landed there. Returns the merge commit GitHub reports, which the rebase
     * replaced by copies: no history of `develop` contains it.
     */
    async function landedLine(method: 'squash' | 'rebase' | 'merge'): Promise<string> {
      sandbox = await buildSandbox('release/1.6')
      const { lines } = sandbox
      lines.branchFrom(FEATURE, 'release/1.6')
      lines.commitOn(FEATURE, 'feature-one.txt')
      lines.commitOn(FEATURE, 'feature-two.txt')
      lines.publish(FEATURE)
      sandbox.gh.diff(100, lines.repo.git(['diff', `release/1.6...${FEATURE}`]))
      const merged = {
        squash: () => lines.squashMerge('release/1.6', FEATURE, 'feat(#42): add stuff (#100)'),
        rebase: () => lines.rebaseMerge('release/1.6', FEATURE),
        merge: () => lines.mergeCommit('release/1.6', FEATURE, 'Merge pull request #100 from FakeOrg/feature/42-add-stuff')
      }[method]()
      sandbox.gh.prs('merged', [mergedPr(100, 42, 'release/1.6', merged)])
      lines.commitOn('develop', 'dev.txt')
      lines.publish('develop')
      lines.rebase('release/1.6', 'develop')
      lines.fastForward('develop', 'release/1.6')
      return merged
    }

    const isAncestor = (commit: string): boolean => {
      try {
        sandbox.lines.repo.git(['merge-base', '--is-ancestor', commit, 'origin/develop'])
        return true
      } catch {
        return false
      }
    }

    it.each(['squash', 'rebase', 'merge'] as const)('reads a ticket merged by %s into a line, then rebased onto the working branch, as present on it', async (method) => {
      const merged = await landedLine(method)
      // by hash it is missing: the merge commit the pull request reports is in no history of develop
      expect(isAncestor(merged)).toBe(false)

      const res = await sandbox.run(['work-present', '42'])
      expect(res.stderr).toBe('')
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Work of #42 on develop:')
      expect(res.stdout).toContain('pull request #100')
      expect(res.stdout).toContain('#42 is on develop.')
    })

    // #1439 — `sf workflow line move` asks for one line after another: the merged pull requests it has read with `ticket-facts` are handed over, not listed again
    describe('--merged-from <file>: the merged pull requests the caller has read already', () => {
      const factsFile = (records: unknown): string => {
        const file = path.join(sandbox.dir, 'merged-from.json')
        writeFileSync(file, typeof records === 'string' ? records : JSON.stringify(records))
        return file
      }
      const fact = (mergeCommit: string, over: Record<string, unknown> = {}) => ({ number: 100, head: FEATURE, base: 'release/1.6', mergedAt: MERGED_AT, mergeCommit, patchId: null, ...over })

      it('gives the verdict of the list it is given, and never asks GitHub for the list of merged pull requests', async () => {
        const merged = await landedLine('squash')
        // GitHub would answer that the ticket has none: only the file says otherwise
        sandbox.gh.prs('merged', [])
        expect((await sandbox.run(['work-present', '42', 'develop'])).code).toBe(1)

        const res = await sandbox.run(['work-present', '42', 'develop', '--merged-from', factsFile([fact(merged)])])
        expect(res.stderr).toBe('')
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('pull request #100')
        expect(res.stdout).toContain('#42 is on develop.')
      })

      it('reads the option wherever it stands, before the branch too', async () => {
        const merged = await landedLine('squash')
        sandbox.gh.prs('merged', [])
        const res = await sandbox.run(['work-present', '42', '--merged-from', factsFile([fact(merged)]), 'develop'])
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('Work of #42 on develop:')
      })

      it('reads an empty list as a ticket with no merged pull request (exit 1), and a file that is no list as cannot tell (exit 2)', async () => {
        await landedLine('squash')
        const none = await sandbox.run(['work-present', '42', 'develop', '--merged-from', factsFile([])])
        expect(none.code).toBe(1)
        expect(none.stdout).toContain('#42 has no merged pull request')

        for (const content of ['{"number":100}', 'not json']) {
          const bad = await sandbox.run(['work-present', '42', 'develop', '--merged-from', factsFile(content)])
          expect(bad.code).toBe(2)
          expect(bad.stderr).toContain('given with --merged-from could not be read')
        }
        const missing = await sandbox.run(['work-present', '42', 'develop', '--merged-from', path.join(sandbox.dir, 'nothing.json')])
        expect(missing.code).toBe(2)
      })

      it('ignores a record that has no merge commit, or a merge commit that is no commit name', async () => {
        await landedLine('squash')
        const res = await sandbox.run(['work-present', '42', 'develop', '--merged-from', factsFile([fact('not-a-commit'), fact('f'.repeat(40), { mergeCommit: null }), fact(''.padEnd(40, 'z'))])])
        expect(res.code).toBe(1)
        expect(res.stdout).toContain('#42 has no merged pull request')
      })

      it.each([
        ['an option with no file', ['work-present', '42', 'develop', '--merged-from']],
        ['an empty file name', ['work-present', '42', 'develop', '--merged-from', '']],
        ['another option', ['work-present', '42', '--list']],
        ['a second branch', ['work-present', '42', 'develop', 'master']]
      ])('refuses %s with its usage', async (_name, args) => {
        sandbox = await buildSandbox('release/1.6')
        const res = await sandbox.run(args)
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('Usage: workflow-cli.sh work-present <ticket-number> [<branch>] [--merged-from <file>]')
      })
    })

    it('takes the branch to look on, the rewritten line itself included', async () => {
      await landedLine('squash')
      // the line was rebased too: the squash commit it was merged as is gone from it, and its copy is there
      const res = await sandbox.run(['work-present', '42', 'release/1.6'])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Work of #42 on release/1.6:')
    })

    it('reads a ticket still only on its line as absent from the working branch', async () => {
      sandbox = await buildSandbox('release/1.6')
      const { lines } = sandbox
      lines.branchFrom(FEATURE, 'release/1.6')
      lines.commitOn(FEATURE, 'feature-one.txt')
      lines.publish(FEATURE)
      const squash = lines.squashMerge('release/1.6', FEATURE, 'feat(#42): add stuff (#100)')
      sandbox.gh.prs('merged', [mergedPr(100, 42, 'release/1.6', squash)])

      const onDevelop = await sandbox.run(['work-present', '42'])
      expect(onDevelop.code).toBe(1)
      expect(onDevelop.stdout).toContain('not on develop')
      expect(onDevelop.stdout).toContain('#42 is not (fully) on develop.')
      expect((await sandbox.run(['work-present', '42', 'release/1.6'])).code).toBe(0)
    })

    it('reads a rebase that was resolved by hand as absent: its patch is no longer the merged one', async () => {
      sandbox = await buildSandbox('release/1.6')
      const { lines } = sandbox
      lines.commitOn('develop', 'shared.txt', 'A\nB\nC\n')
      lines.publish('develop')
      lines.branchFrom('release/1.7', 'develop')
      lines.branchFrom(FEATURE, 'release/1.7')
      lines.commitOn(FEATURE, 'shared.txt', 'A\nB-feature\nC\n')
      lines.publish(FEATURE)
      sandbox.gh.diff(100, lines.repo.git(['diff', `release/1.7...${FEATURE}`]))
      const squash = lines.squashMerge('release/1.7', FEATURE, 'feat(#42): add stuff (#100)')
      sandbox.gh.prs('merged', [mergedPr(100, 42, 'release/1.7', squash)])
      lines.commitOn('develop', 'shared.txt', 'A\nB-develop\nC\n')
      lines.publish('develop')
      lines.rebaseResolving('release/1.7', 'develop', 'shared.txt', 'A\nB-resolved\nC\n')
      lines.fastForward('develop', 'release/1.7')

      const res = await sandbox.run(['work-present', '42'])
      expect(res.code).toBe(1)
      expect(res.stdout).toContain('not on develop')
    })

    it('needs every merged pull request of the ticket: a follow-up that is not there keeps it absent', async () => {
      const merged = await landedLine('squash')
      const { lines } = sandbox
      lines.branchFrom('feature/42-follow-up', 'release/1.6')
      lines.commitOn('feature/42-follow-up', 'follow-up.txt')
      lines.publish('feature/42-follow-up')
      const followUp = lines.squashMerge('release/1.6', 'feature/42-follow-up', 'feat(#42): follow up (#101)')
      sandbox.gh.prs('merged', [mergedPr(100, 42, 'release/1.6', merged), mergedPr(101, 42, 'release/1.6', followUp, { headRefName: 'feature/42-follow-up' })])

      const res = await sandbox.run(['work-present', '42'])
      expect(res.code).toBe(1)
      expect(res.stdout).toMatch(/pull request #100 .*: on develop/)
      expect(res.stdout).toMatch(/pull request #101 .*: not on develop/)
    })

    it('finds the pull request of a ticket that another ticket branch resolved (one pull request, several tickets)', async () => {
      const merged = await landedLine('squash')
      sandbox.gh.prs('merged', [mergedPr(100, 43, 'release/1.6', merged, { headRefName: 'feature/43-other', body: 'Resolves #43\nResolves #42' })])
      const res = await sandbox.run(['work-present', '42'])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('pull request #100')
    })

    it('says so when the ticket has no merged pull request', async () => {
      sandbox = await buildSandbox('release/1.6')
      sandbox.gh.prs('merged', [mergedPr(100, 43, 'develop', 'a'.repeat(40))])
      const res = await sandbox.run(['work-present', '42'])
      expect(res.code).toBe(1)
      expect(res.stdout).toContain('#42 has no merged pull request')
    })

    it('cannot tell when GitHub does not answer', async () => {
      sandbox = await buildSandbox('release/1.6')
      // no gh answer at all: a gh that fails
      writeFileSync(path.join(sandbox.dir, 'bin', 'gh'), '#!/bin/bash\nexit 1\n')
      const res = await sandbox.run(['work-present', '42'])
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('merged pull requests of #42 could not be read')
    })

    it('prints its usage for something that is not a ticket number', async () => {
      sandbox = await buildSandbox('release/1.6')
      const res = await sandbox.run(['work-present', 'abc'])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('Usage: workflow-cli.sh work-present <ticket-number> [<branch>]')
    })

    describe('a merge commit this clone cannot get', () => {
      const GONE = 'f'.repeat(40)

      it('asks GitHub whether it is an ancestor of the branch', async () => {
        sandbox = await buildSandbox('release/1.6')
        sandbox.gh.prs('merged', [mergedPr(100, 42, 'develop', GONE)])
        sandbox.gh.compare(GONE, 'ahead')
        expect((await sandbox.run(['work-present', '42'])).code).toBe(0)
        sandbox.gh.compare(GONE, 'diverged')
        expect((await sandbox.run(['work-present', '42'])).code).toBe(1)
      })

      it('cannot tell when GitHub does not answer either', async () => {
        sandbox = await buildSandbox('release/1.6')
        sandbox.gh.prs('merged', [mergedPr(100, 42, 'develop', GONE)])
        const res = await sandbox.run(['work-present', '42'])
        expect(res.code).toBe(2)
        expect(res.stdout).toContain('cannot be told')
        expect(res.stderr).toContain('cannot be told')
      })

      it('finds the merged content among what the branch committed since, by its patch', async () => {
        sandbox = await buildSandbox('release/1.6')
        const { lines } = sandbox
        lines.branchFrom(FEATURE, 'develop')
        lines.commitOn(FEATURE, 'shipped.txt')
        lines.publish(FEATURE)
        sandbox.gh.diff(100, lines.repo.git(['diff', `develop...${FEATURE}`]))
        // the same change, committed on develop under a commit of its own
        lines.commitOn('develop', 'shipped.txt')
        lines.publish('develop')
        sandbox.gh.prs('merged', [mergedPr(100, 42, 'develop', GONE)])
        const res = await sandbox.run(['work-present', '42'])
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('on develop')
      })
    })

    describe('in a shallow clone', () => {
      async function shallowClone(): Promise<string> {
        const clone = `${sandbox.dir}-shallow`
        sandbox.lines.repo.git(['clone', '--quiet', '--depth', '1', '--branch', 'develop', `file://${sandbox.lines.repo.originDir}`, clone])
        writeFileSync(path.join(clone, '.saasfoundry.json'), JSON.stringify({ workflow: { tool: 'github-projects', workingBranch: 'develop', prTargetBranch: 'develop', releaseBranch: 'master' } }))
        return clone
      }

      afterEach(async () => {
        await rm(`${sandbox.dir}-shallow`, { recursive: true, force: true })
      })

      it('deepens it far enough to read the ticket as present', async () => {
        await landedLine('squash')
        const clone = await shallowClone()
        expect(sandbox.lines.repo.git(['rev-parse', '--is-shallow-repository'], clone)).toBe('true')
        const res = await sandbox.run(['work-present', '42'], { cwd: clone })
        expect(res).toMatchObject({ code: 0, stderr: '' })
        expect(res.stdout).toContain('#42 is on develop.')
      })

      it('says it cannot tell when it cannot deepen it', async () => {
        await landedLine('squash')
        const clone = await shallowClone()
        sandbox.lines.repo.git(['remote', 'set-url', 'origin', path.join(sandbox.dir, 'no-such-origin.git')], clone)
        const res = await sandbox.run(['work-present', '42'], { cwd: clone })
        expect(res.code).toBe(2)
        expect(res.stdout).toContain('cannot be told')
      })
    })
  })
})
