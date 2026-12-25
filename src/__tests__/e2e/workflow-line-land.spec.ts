import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { spawnSync } from '../helpers/bounded-child'
import {
  developerMerges,
  forgeEnv,
  forgeState,
  forgeStub,
  ghCalls,
  githubOrigin,
  hookLog,
  installOriginHook,
  listCalls,
  pullRequestBase,
  requirePullRequestFor,
  seedPullRequest,
  seedRuleset,
  setForge,
  whenListed,
  type ForgeStub,
  type MergeMethod
} from '../helpers/lines-forge-stub'
import { linesRepo, milestone, type LinesRepo } from '../helpers/lines-git-fixture'
import { workflowConfigFromPreset } from '../../prompts/workflow.prompts'
import { writeManifest } from '../../utils'
import type { Milestone } from '../../lines/milestones'

const CLI_ROOT = resolve(__dirname, '../../..')
/** U+202E, which reorders the text after it, and ESC, which starts a terminal sequence: written as code points, so that the source holds none. */
const RLO = String.fromCodePoint(0x202e)
const ESC = String.fromCodePoint(0x1b)

// #1440 (FR-LINES-009) — `sf workflow line land` through the compiled CLI, on a real repository with a real (bare) origin. The ticket tool is a script, GitHub is
// a stub `gh` (the pull requests and the rulesets) plus a `pre-receive` hook on the origin that refuses every push to the working branch (the `pull_request` rule of
// the repository: only the merge of a pull request moves it, and the stub plays the developer's merge on the bare origin). No spec reaches GitHub.

const CLOSED_SIX = milestone('v1.6.0', '2026-12-31', 'closed')
const TRAIN: Milestone[] = [CLOSED_SIX, milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]
const STREAMS = { streams: [{ name: 'skylode', label: 'stream:skylode' }] }

describe('sf workflow line land through the compiled CLI', () => {
  let fixture: LinesRepo
  let stub: ForgeStub
  let hookBaseline = 0
  let ghBaseline = 0

  const writeProjectManifest = async (lines: Record<string, unknown> = STREAMS, workflowPatch: Record<string, unknown> = {}) => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, {
      version: '1.6.0',
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: 'external',
      workflow: { ...workflow, ...workflowPatch, lines }
    } as never)
  }

  /** The workflow CLI of the project: answers `milestone list --state open|closed --json`. */
  const withForge = (milestones: Milestone[]): void => {
    const dir = join(fixture.dir, '.claude/skills/sf-workflow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'open.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'open')))
    writeFileSync(join(dir, 'closed.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'closed')))
    writeFileSync(
      join(dir, 'workflow-cli.sh'),
      `#!/usr/bin/env bash
case "$*" in
  "milestone list --state open --json") cat "$(dirname "$0")/open.json" ;;
  "milestone list --state closed --json") cat "$(dirname "$0")/closed.json" ;;
  *) exit 9 ;;
esac
`
    )
    chmodSync(join(dir, 'workflow-cli.sh'), 0o755)
  }

  let scratchRoot: string
  beforeEach(async () => {
    fixture = linesRepo()
    stub = forgeStub()
    scratchRoot = mkdtempSync(join(tmpdir(), 'sf-land-e2e-tmp-'))
    githubOrigin(fixture.repo.git, fixture.repo.originDir)
    installOriginHook(stub, fixture.repo.originDir)
    await writeProjectManifest()
    withForge(TRAIN)
  })
  afterEach(() => {
    fixture.cleanup()
    stub.cleanup()
    rmSync(scratchRoot, { recursive: true, force: true })
  })

  /** The environment of the compiled CLI: no colour, the stub `gh` first on the PATH, no token, and a temporary directory of the spec's own. */
  const cliEnv = (): NodeJS.ProcessEnv => forgeEnv(stub, { ...fixture.env, SF_SKILL_NO_WARN: '1', FORCE_COLOR: '0', NO_COLOR: undefined, TMPDIR: scratchRoot, TMP: scratchRoot, TEMP: scratchRoot })

  const line = (...args: string[]) => {
    hookBaseline = hookLog(stub).length
    ghBaseline = ghCalls(stub).length
    const run = spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'line', ...args], { cwd: fixture.dir, encoding: 'utf8', env: cliEnv() })
    // the command never merges: no call of the stub reaches a merge, whatever the run (a run that asked the forge nothing leaves no log)
    const argv = existsSync(join(stub.dir, 'argv.log')) ? readFileSync(join(stub.dir, 'argv.log'), 'utf8') : ''
    expect(argv).not.toMatch(/pr merge|\/merge\b/)
    return run
  }
  const land = (...args: string[]) => line('land', ...args)
  /** What the origin saw pushed since the last run of the CLI, as `<verb> <branch>`, in the order they arrived. */
  const pushed = (): string[] =>
    hookLog(stub)
      .slice(hookBaseline)
      .map((entry) => {
        const [verb, ref] = entry.split(' ')
        return `${verb} ${ref.replace('refs/heads/', '')}`
      })
  const gh = (): string[] => ghCalls(stub).slice(ghBaseline)

  const git = (args: string[], cwd?: string): string => fixture.repo.git(args, cwd)
  const originRef = (branch: string): string => {
    try {
      return git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], fixture.repo.originDir)
    } catch {
      return ''
    }
  }
  const originRefs = (): string => git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], fixture.repo.originDir)
  const originCount = (range: string): number => Number(git(['rev-list', '--count', range], fixture.repo.originDir))
  const originParents = (rev: string): string[] => git(['rev-list', '--parents', '-n', '1', rev], fixture.repo.originDir).split(' ').slice(1)
  const originIsAncestor = (older: string, newer: string): boolean => {
    try {
      git(['merge-base', '--is-ancestor', older, newer], fixture.repo.originDir)
      return true
    } catch {
      return false
    }
  }
  const pulls = () => forgeState(stub).pullRequests ?? []

  /**
   * The lines of a project that shipped 1.6.0 and cut 1.7.0 and 1.8.0 early: develop at a base commit, milestone/1.7.0 (seven.txt, seven2.txt) and milestone/1.8.0
   * (eight.txt) on it, then develop takes fix.txt, so that the line is behind it. `conflict` makes the first commit of the line write shared.txt, which develop's fix also
   * writes. Once it is set up, no push reaches develop any more: only the stub's merge does.
   */
  const train = (conflict = false): void => {
    fixture.repo.commit('shared.txt', 'base\n')
    git(['push', '-q', 'origin', 'develop'])
    git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
    fixture.repo.commit(conflict ? 'shared.txt' : 'seven.txt', conflict ? 'seven\n' : undefined)
    fixture.repo.commit('seven2.txt')
    git(['push', '-q', 'origin', 'milestone/1.7.0'])
    git(['checkout', '-q', '-b', 'milestone/1.8.0', 'milestone/1.7.0'])
    fixture.repo.commit('eight.txt')
    git(['push', '-q', 'origin', 'milestone/1.8.0'])
    git(['checkout', '-q', 'develop'])
    fixture.repo.commit(conflict ? 'shared.txt' : 'fix.txt', conflict ? 'develop\n' : undefined)
    git(['push', '-q', 'origin', 'develop'])
    git(['fetch', '-q', 'origin'])
    requirePullRequestFor(stub, 'develop')
  }
  /** Two open pull requests whose base is the line, as tickets of the milestone have. */
  const ticketPullRequests = (title = 'Ticket'): void => {
    for (const [number, branch] of [
      [11, 'feature/1501-x'],
      [14, 'feature/1504-z']
    ] as const) {
      git(['push', '-q', 'origin', `milestone/1.7.0:refs/heads/${branch}`])
      seedPullRequest(stub, { number, title: `${title} ${number}`, baseRefName: 'milestone/1.7.0', headRefName: branch, headRefOid: originRef(branch) })
    }
  }

  /** The stream `skylode`, cut from the working branch with one commit of its own, and published. */
  const cutStream = (): void => {
    git(['checkout', '-q', '-b', 'stream/skylode', 'develop'])
    fixture.repo.commit('stream.txt')
    git(['push', '-q', 'origin', 'stream/skylode'])
    git(['checkout', '-q', 'develop'])
  }
  /**
   * A line of the same name cut again from the working branch once its first life is over (landed with a merge commit, and deleted): from what origin has now, with
   * a commit of its own, published or not. The pull request that landed the first one is still on the forge, merged.
   */
  const cutAgain = (branch: string, file: string, options: { publish: boolean }): void => {
    git(['fetch', '-q', 'origin'])
    git(['checkout', '-q', '-B', branch, 'origin/develop'])
    fixture.repo.commit(file)
    if (options.publish) git(['push', '-q', 'origin', branch])
    git(['checkout', '-q', 'develop'])
  }
  /** What a push of someone else leaves on origin: a commit on top of the line, at the commit it was; returns that commit, which no branch of the specs holds. */
  const lateCommit = (branch: string): string => {
    git(['checkout', '-q', '--detach', `origin/${branch}`])
    fixture.repo.commit('late.txt')
    const sha = git(['rev-parse', 'HEAD'])
    git(['push', '-q', 'origin', `${sha}:refs/heads/late-tmp`])
    git(['checkout', '-q', 'develop'])
    return sha
  }

  /** The first run, the developer's merge, and the second run: what the whole landing looks like. */
  const landed = (method: MergeMethod, options: { deleteHead?: boolean } = {}) => {
    const first = land('1.7.0')
    expect(first.status).toBe(0)
    developerMerges(stub, 200, method, options)
    return { first, second: land('1.7.0') }
  }

  // #1575: the ticket of the landing pull request, in a project that names its tickets by a key
  describe('in key style', () => {
    const KEY = { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } }

    it('writes the key as it is in the title of the landing pull request', async () => {
      await writeProjectManifest(STREAMS, KEY)
      train()
      const run = land('1.7.0', '--ticket', 'PROJ-1440')
      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' })
      expect(pulls().find((pull) => pull.number === 200)?.title).toBe('chore(PROJ-1440): land milestone/1.7.0 on develop')
    })

    it('refuses a number with exit 1, and a style that does not hold with exit 2, before any call', async () => {
      await writeProjectManifest(STREAMS, KEY)
      train()
      const number = land('1.7.0', '--ticket', '1440')
      expect(number.status).toBe(1)
      expect(number.stderr).toContain('--ticket takes a ticket key such as PROJ-12, got "1440".')
      expect([...pushed(), ...gh()]).toEqual([])
      await writeProjectManifest(STREAMS, { ...KEY, ticketKey: { style: 'jira' } })
      const field = land('1.7.0')
      expect(field.status).toBe(2)
      expect(field.stderr).toContain('workflow.ticketKey.style is neither "number" nor "key"')
      expect([...pushed(), ...gh()]).toEqual([])
    })
  })

  describe('AC-1: after 1.6.0 is released, the line reaches the working branch with one merge commit and is deleted', () => {
    it('updates the line, opens a draft landing pull request and stops; once the developer merged it, retargets the pull requests into the line and deletes it', () => {
      train()
      ticketPullRequests()
      const develop = originRef('develop')

      const first = land('1.7.0')

      expect(first.status).toBe(0)
      expect(first.stderr).toBe('')
      // the final update: the line sits on develop now, with its own patches unchanged, one push, with a lease, and none to the working branch
      expect(originIsAncestor('develop', 'milestone/1.7.0')).toBe(true)
      expect(git(['diff', '--name-only', 'develop..milestone/1.7.0'], fixture.repo.originDir).split('\n')).toEqual(['seven.txt', 'seven2.txt'])
      expect(pushed()).toEqual(['update milestone/1.7.0'])
      expect(originRef('develop')).toBe(develop)
      // the landing pull request: a draft from the line into the working branch, that closes nothing
      expect(pulls().filter((pull) => pull.number === 200)).toEqual([
        expect.objectContaining({ title: 'chore: land milestone/1.7.0 on develop', headRefName: 'milestone/1.7.0', baseRefName: 'develop', isDraft: true, state: 'OPEN' })
      ])
      expect(pulls().find((pull) => pull.number === 200)?.body).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b\s+#/i)
      expect(gh().filter((call) => /^(POST|PATCH|PUT|DELETE) /.test(call))).toEqual(['POST repos/example/lines/pulls'])
      // what the report says: the plan came first, the landing waits for the merge, and the method to merge with is named
      expect(first.stdout.indexOf('Line land: milestone 1.7.0')).toBeGreaterThan(-1)
      expect(first.stdout.indexOf('Line land: milestone 1.7.0')).toBeLessThan(first.stdout.indexOf('waits for the merge of #200'))
      expect(first.stdout).toContain('gh pr merge 200 --merge')
      expect(first.stdout).toContain('retargeted to develop after the merge')
      expect(git(['branch', '--show-current'])).toBe('develop')
      expect(git(['status', '--porcelain'])).toBe('')
      expect(git(['for-each-ref', 'refs/sf-line-sync'])).toBe('')

      // the developer merges with a merge commit
      const tip = originRef('milestone/1.7.0')
      developerMerges(stub, 200, 'merge')
      const second = land('1.7.0')

      expect(second.status).toBe(0)
      expect(second.stderr).toBe('')
      // one merge commit for 1.7.0: the first parent is the old develop, the second is the tip of the line, and the first-parent history shows it once
      expect(originParents('develop')).toEqual([develop, tip])
      expect(git(['log', '--first-parent', '--merges', '--format=%s', `${develop}..develop`], fixture.repo.originDir).split('\n')).toHaveLength(1)
      // the line is deleted, with one push of a deletion and none to develop; the pull requests that went into it go to develop now
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(pushed()).toEqual(['delete milestone/1.7.0'])
      expect(pullRequestBase(stub, 11)).toBe('develop')
      expect(pullRequestBase(stub, 14)).toBe('develop')
      expect(() => git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/milestone/1.7.0'])).toThrow()
      // the order of the lines afterwards: 1.7.0 is the working branch's, milestone/1.8.0 is the first line
      expect(second.stdout).toContain('landed on develop and is deleted')
      expect(second.stdout).toContain('The lines are now: develop (1.7.0) → milestone/1.8.0')
      expect(second.stdout).toMatch(/retarget\s+done\s+#11/)
      expect(second.stdout).toMatch(/retarget\s+done\s+#14/)
      expect(second.stdout).toMatch(/delete\s+done\s+milestone\/1\.7\.0 deleted on origin/)

      // a third run finds it done: nothing is pushed and nothing is written on the forge
      const third = land('1.7.0')
      expect(third.status).toBe(0)
      expect(third.stdout).toContain('landed on develop and is deleted')
      expect(third.stdout).toMatch(/delete\s+already\s+milestone\/1\.7\.0 is not on origin/)
      expect(pushed()).toEqual([])
      expect(gh().filter((call) => /^(POST|PATCH|PUT|DELETE) /.test(call))).toEqual([])
    })

    it('finds the merged pull request when the forge deleted the head branch and retargeted the pull requests by itself: the deletion is "already"', () => {
      train()
      ticketPullRequests()

      const { second } = landed('merge', { deleteHead: true })

      expect(second.status).toBe(0)
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(second.stdout).toMatch(/delete\s+already\s+milestone\/1\.7\.0 is not on origin: the pull request #200 landed it/)
      expect(pushed()).toEqual([])
      expect(pullRequestBase(stub, 11)).toBe('develop')
    })

    it('names the branch of a line as well as its version', () => {
      train()

      const run = land('milestone/1.7.0', '--ticket', '1440')

      expect(run.status).toBe(0)
      expect(pulls().find((pull) => pull.number === 200)?.title).toBe('chore(#1440): land milestone/1.7.0 on develop')
    })
  })

  describe('AC-2: with land: rebase, the working branch takes the commits of the rebased line', () => {
    beforeEach(async () => {
      await writeProjectManifest({ ...STREAMS, land: 'rebase' })
    })

    it('verifies a rebase-merge by content: no merge commit, the tree of the line, the line deleted', () => {
      train()

      const first = land('1.7.0')
      expect(first.status).toBe(0)
      expect(first.stdout).toContain('gh pr merge 200 --rebase')
      const develop = originRef('develop')
      const tree = git(['rev-parse', 'milestone/1.7.0^{tree}'], fixture.repo.originDir)
      developerMerges(stub, 200, 'rebase')
      const second = land('1.7.0')

      expect(second.status).toBe(0)
      expect(second.stderr).toBe('')
      expect(git(['rev-list', '--merges', `${develop}..develop`], fixture.repo.originDir)).toBe('')
      expect(originCount(`${develop}..develop`)).toBe(2)
      expect(git(['rev-parse', 'develop^{tree}'], fixture.repo.originDir)).toBe(tree)
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(second.stdout).toContain('landed on develop and is deleted')
      expect(second.stdout).not.toContain('Warnings')
    })

    it('verifies a true fast-forward: develop is the line', () => {
      train()
      expect(land('1.7.0').status).toBe(0)
      const tip = originRef('milestone/1.7.0')
      developerMerges(stub, 200, 'fast-forward')

      const second = land('1.7.0')

      expect(second.status).toBe(0)
      expect(originRef('develop')).toBe(tip)
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(second.stdout).toContain('landed on develop and is deleted')
    })
  })

  describe('a landing merged another way than the configured one is a warning, and the line is still deleted', () => {
    it('a squash under land: merge names the squash and its cost', () => {
      train()

      const { second } = landed('squash')

      expect(second.status).toBe(0)
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(second.stdout).toContain('Warnings (1)')
      expect(second.stdout).toMatch(/landed by a squash, and workflow\.lines\.land is merge/)
    })

    it('a merge commit under land: rebase says that the history is not linear', async () => {
      await writeProjectManifest({ ...STREAMS, land: 'rebase' })
      train()

      const { second } = landed('merge')

      expect(second.status).toBe(0)
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(second.stdout).toMatch(/landed with a merge commit, and workflow\.lines\.land is rebase/)
    })
  })

  describe('AC-3: a line before the active milestone is released is refused, and nothing is changed', () => {
    it('refuses while the milestone before it is open, naming it, with exit 2 and no write on the origin or the forge', () => {
      withForge([milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')])
      train()
      ticketPullRequests()
      const refs = originRefs()

      const run = land('1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('1.6.0 is not released: its milestone "v1.6.0" is open')
      expect(run.stderr).toContain('Land milestone/1.7.0 once 1.6.0 has shipped')
      expect(run.stdout).toBe('')
      expect(originRefs()).toBe(refs)
      expect(pushed()).toEqual([])
      expect(gh().filter((call) => /^(POST|PATCH|PUT|DELETE) /.test(call))).toEqual([])
      expect(pulls()).toHaveLength(2)
    })

    it('refuses the milestone after the next one too, and a branch of a release line', () => {
      train()
      const next = land('1.8.0')
      expect(next.status).toBe(2)
      expect(next.stderr).toContain('1.7.0 is not released')
      const release = land('rc-1.6.0')
      expect(release.status).toBe(2)
      expect(release.stderr).toContain('is a release line')
      expect(release.stderr).toContain('ships through its release pull request')
    })

    it('refuses to land the working branch, a branch that is no line, and a name that is no version', () => {
      train()
      expect(land('develop').stderr).toContain('is the working branch')
      expect(land('feature/1433-find-the-lines').stderr).toContain('is no line of this project')
      expect(land('not a version').status).toBe(1)
      expect(land().stderr).toContain('Name the line to land')
    })

    it('refuses while the release that shipped is not merged back into the working branch (D5), naming the commits', async () => {
      await writeProjectManifest(STREAMS, { releaseBranch: 'master' })
      train()
      git(['checkout', '-q', '-b', 'master', 'develop~1'])
      fixture.repo.commit('shipped.txt')
      git(['push', '-q', 'origin', 'master'])
      git(['checkout', '-q', 'develop'])
      git(['fetch', '-q', 'origin'])
      const refs = originRefs()

      const run = land('1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('master has 1 commit that develop does not have')
      expect(run.stderr).toContain('Merge the sync-back pull request')
      expect(originRefs()).toBe(refs)
      expect(pushed()).toEqual([])
    })

    it('goes on when the release that shipped is merged back (a merge commit, or by content)', async () => {
      await writeProjectManifest(STREAMS, { releaseBranch: 'master' })
      train()
      git(['push', '-q', 'origin', 'develop~1:refs/heads/master'])
      git(['fetch', '-q', 'origin'])

      expect(land('1.7.0').status).toBe(0)
    })

    it('refuses a line that is not on origin, naming the way to publish it, and one that was never cut', () => {
      train()
      git(['branch', 'milestone/1.9.0', 'develop'])
      const local = land('1.9.0')
      expect(local.status).toBe(2)
      expect(local.stderr).toContain('exists in this clone only')
      expect(local.stderr).toContain('git push -u origin milestone/1.9.0')
      const missing = land('1.10.0')
      expect(missing.status).toBe(2)
      expect(missing.stderr).toContain('is not on origin, and no merged pull request landed it')
    })
  })

  describe('what stops a landing half-way', () => {
    it('a pull request that cannot be retargeted stops the deletion: the line stays, exit 1, and a rerun finishes', () => {
      train()
      ticketPullRequests()
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      setForge(stub, { fail: 'pr-edit' })

      const second = land('1.7.0')

      expect(second.status).toBe(1)
      expect(second.stdout).toContain('Line land: milestone/1.7.0 is NOT complete')
      expect(second.stdout).toMatch(/delete\s+skipped\s+not attempted/)
      expect(originRef('milestone/1.7.0')).not.toBe('')
      expect(pushed()).toEqual([])

      setForge(stub, { fail: null })
      const third = land('1.7.0')
      expect(third.status).toBe(0)
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(pullRequestBase(stub, 11)).toBe('develop')
    })

    it('a line that grew after the merge is refused, never deleted, and nothing is retargeted', () => {
      train()
      ticketPullRequests()
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      git(['checkout', '-q', '--detach', 'origin/milestone/1.7.0'])
      fixture.repo.commit('late.txt')
      git(['push', '-q', 'origin', 'HEAD:refs/heads/milestone/1.7.0'])
      git(['checkout', '-q', 'develop'])
      const refs = originRefs()

      const second = land('1.7.0')

      expect(second.status).toBe(2)
      expect(second.stderr).toContain('has 1 commit that develop does not have, pushed after the merge of #200')
      expect(originRefs()).toBe(refs)
      expect(pullRequestBase(stub, 11)).toBe('milestone/1.7.0')
      expect(pushed()).toEqual([])
    })

    it('a final update that conflicts stops before anything is pushed or opened: exit 1, with the way to do it by hand', () => {
      train(true)
      const refs = originRefs()

      const run = land('1.7.0')

      expect(run.status).toBe(1)
      expect(run.stdout).toContain('Line land: milestone/1.7.0 is NOT complete')
      expect(run.stdout).toMatch(/update\s+failed\s+milestone\/1\.7\.0 conflicts when replayed onto develop: shared\.txt/)
      expect(run.stdout).toContain('Nothing was pushed')
      expect(originRefs()).toBe(refs)
      expect(pulls()).toEqual([])
      expect(git(['worktree', 'list']).split('\n')).toHaveLength(1)
      expect(readdirSync(scratchRoot)).toEqual([])
    })

    it('a pull request the forge refused to open leaves the line updated, and a rerun opens it without updating again', () => {
      train()
      setForge(stub, { fail: 'pr-create' })

      const first = land('1.7.0')

      expect(first.status).toBe(1)
      expect(first.stdout).toMatch(/update\s+done/)
      expect(first.stdout).toMatch(/pull request\s+failed/)
      expect(pulls()).toEqual([])
      expect(originIsAncestor('develop', 'milestone/1.7.0')).toBe(true)

      setForge(stub, { fail: null })
      const second = land('1.7.0')

      expect(second.status).toBe(0)
      expect(second.stdout).toMatch(/update\s+already/)
      expect(second.stdout).toMatch(/pull request\s+done\s+#200 opened as a draft/)
      expect(pushed()).toEqual([])
    })

    it('a second run before the merge finds the open pull request: nothing is opened twice', () => {
      train()
      expect(land('1.7.0').status).toBe(0)

      const again = land('1.7.0')

      expect(again.status).toBe(0)
      expect(again.stdout).toMatch(/pull request\s+already\s+#200 is open/)
      expect(pulls().filter((pull) => pull.headRefName === 'milestone/1.7.0')).toHaveLength(1)
      expect(pushed()).toEqual([])
    })

    it('a rule of the forge that forbids deleting the line is named before anything is pushed', () => {
      train()
      seedRuleset(stub, { name: 'keep every branch', conditions: { ref_name: { include: ['refs/heads/**'] } }, rules: [{ type: 'deletion' }] })
      const refs = originRefs()

      const run = land('1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toMatch(/milestone\/1\.7\.0 cannot be deleted: ruleset \d+ of example\/lines forbids deleting it/)
      expect(originRefs()).toBe(refs)
      expect(pulls()).toEqual([])
    })

    it('a rule that refuses a force push on the line is named before anything is pushed, when the final update is a rebase', () => {
      train()
      seedRuleset(stub, { name: 'no force', conditions: { ref_name: { include: ['refs/heads/milestone/*'] } }, rules: [{ type: 'non_fast_forward' }] })
      const refs = originRefs()

      const run = land('1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('refuses a force push (ruleset "no force"')
      expect(originRefs()).toBe(refs)
      expect(pulls()).toEqual([])
    })
  })

  describe('workflow.lines.sync: merge: the final update is a merge of the working branch into the line, pushed as a fast-forward', () => {
    it('is accepted by a rule that refuses force pushes', async () => {
      await writeProjectManifest({ ...STREAMS, sync: 'merge' })
      train()
      seedRuleset(stub, {
        name: 'SaaSFoundry lines: milestone and stream',
        conditions: { ref_name: { include: ['refs/heads/milestone/*', 'refs/heads/stream/*'] } },
        rules: [{ type: 'non_fast_forward' }]
      })
      const before = originRef('milestone/1.7.0')

      const run = land('1.7.0')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('merged into milestone/1.7.0 (workflow.lines.sync: merge)')
      expect(originIsAncestor(before, 'milestone/1.7.0')).toBe(true)
      expect(originIsAncestor('develop', 'milestone/1.7.0')).toBe(true)
      expect(git(['log', '-1', '--format=%s', 'milestone/1.7.0'], fixture.repo.originDir)).toBe('Merge develop into milestone/1.7.0 (sf workflow line land)')
      expect(pushed()).toEqual(['update milestone/1.7.0'])
    })
  })

  describe('--dry-run reads everything, prints the plan and changes nothing', () => {
    it('before the merge: the plan names the steps, and nothing is rebased, pushed or opened', () => {
      train()
      ticketPullRequests()
      const refs = originRefs()
      const manifest = readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')

      const run = land('1.7.0', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('rebase of milestone/1.7.0 on develop')
      expect(run.stdout).toContain('--force-with-lease=refs/heads/milestone/1.7.0:')
      expect(run.stdout).toContain('open the landing pull request milestone/1.7.0 -> develop (draft, closes no ticket)')
      expect(run.stdout).toContain('Dry run: nothing was rebased, merged, pushed, opened, retargeted or deleted.')
      expect(originRefs()).toBe(refs)
      expect(pushed()).toEqual([])
      expect(gh().filter((call) => /^(POST|PATCH|PUT|DELETE) /.test(call))).toEqual([])
      expect(readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')).toBe(manifest)
      expect(readdirSync(scratchRoot)).toEqual([])
    })

    it('after the merge: the plan names the retargets and the deletion, and the line stays', () => {
      train()
      ticketPullRequests()
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      const refs = originRefs()

      const run = land('1.7.0', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('retarget #11, #14 to develop, each read back')
      expect(run.stdout).toContain('delete milestone/1.7.0 on origin, with a lease on')
      expect(originRefs()).toBe(refs)
      expect(pullRequestBase(stub, 11)).toBe('milestone/1.7.0')
      expect(pushed()).toEqual([])
    })

    it('a refusal is the same with and without it', () => {
      withForge([milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31')])
      train()

      const run = land('1.7.0', '--dry-run')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('1.6.0 is not released')
    })
  })

  describe('a stream is brought back the same way, outside the release order', () => {
    it('lands with --stream, and removes the stream from the manifest of this checkout without committing it', () => {
      train()
      cutStream()

      const first = land('--stream', 'skylode')
      expect(first.status).toBe(0)
      expect(pulls().find((pull) => pull.number === 200)).toEqual(expect.objectContaining({ title: 'chore: land stream/skylode on develop', headRefName: 'stream/skylode', isDraft: true }))
      expect(first.stdout).toContain('Line land: stream skylode (stream/skylode) onto develop')

      developerMerges(stub, 200, 'merge')
      const second = land('--stream', 'skylode')

      expect(second.status).toBe(0)
      expect(originRef('stream/skylode')).toBe('')
      expect(second.stdout).toMatch(/manifest\s+done\s+skylode removed from workflow\.lines\.streams/)
      expect(second.stdout).toContain('not committed')
      const manifest = JSON.parse(readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')) as { workflow: { lines: { streams: unknown[] } } }
      expect(manifest.workflow.lines.streams).toEqual([])
      expect(git(['status', '--porcelain'])).toBe('')
    })

    it('is refused while a milestone the stream owns is open', async () => {
      await writeProjectManifest({ streams: [{ name: 'skylode', label: 'stream:skylode', milestones: ['v1.9.0'] }] })
      withForge([...TRAIN, milestone('v1.9.0', '2027-06-30')])
      train()
      cutStream()

      const run = land('--stream', 'skylode')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('The stream "skylode" owns an open milestone, "v1.9.0"')
      expect(pulls()).toEqual([])
    })

    it('is not held back by the release order: an earlier milestone that is open does not stop it', () => {
      withForge([milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31')])
      train()
      cutStream()

      expect(land('--stream', 'skylode').status).toBe(0)
    })
  })

  describe('a name outlives a line: a line cut again from the working branch after it landed is a new line', () => {
    const MERGED_ONCE = 'chore: land stream/skylode on develop'

    it('a stream landed with a merge commit, deleted, and cut again on origin is prepared and landed like a new one, not refused for ever as grown after its merge', async () => {
      train()
      cutStream()
      expect(land('--stream', 'skylode').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      expect(land('--stream', 'skylode').status).toBe(0)
      expect(originRef('stream/skylode')).toBe('')
      await writeProjectManifest()
      cutAgain('stream/skylode', 'again.txt', { publish: true })
      const refs = originRefs()

      const again = land('--stream', 'skylode')

      expect(again.status).toBe(0)
      expect(again.stderr).toBe('')
      expect(again.stdout).toMatch(/pull request\s+done\s+#201 opened as a draft/)
      expect(originRefs()).toBe(refs)
      expect(pushed()).toEqual([])
      expect(pulls().filter((pull) => pull.headRefName === 'stream/skylode' && pull.state === 'OPEN')).toEqual([expect.objectContaining({ number: 201, isDraft: true, title: MERGED_ONCE })])

      // the second landing of the name is a landing like the first: merged, then the line is deleted and the declaration is removed
      developerMerges(stub, 201, 'merge')
      const last = land('--stream', 'skylode')
      expect(last.status).toBe(0)
      expect(originRef('stream/skylode')).toBe('')
      expect(last.stdout).toMatch(/manifest\s+done\s+skylode removed from workflow\.lines\.streams/)
    })

    it('a stream cut again here and never published is not the one that landed: the declaration stays, and the line is asked to be published', async () => {
      train()
      cutStream()
      expect(land('--stream', 'skylode').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      expect(land('--stream', 'skylode').status).toBe(0)
      await writeProjectManifest()
      cutAgain('stream/skylode', 'again.txt', { publish: false })
      const refs = originRefs()
      const manifest = readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')

      const again = land('--stream', 'skylode')

      expect(again.status).toBe(2)
      expect(again.stderr).toContain('exists in this clone only')
      expect(again.stderr).toContain('git push -u origin stream/skylode')
      expect(again.stdout).toBe('')
      expect(readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')).toBe(manifest)
      expect(originRefs()).toBe(refs)
      expect(pushed()).toEqual([])
      expect(pulls().filter((pull) => pull.state === 'OPEN')).toEqual([])
    })

    it('a milestone line landed with a merge commit, deleted, and cut again on origin is a line to prepare, with its own landing pull request', () => {
      train()
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      expect(land('1.7.0').status).toBe(0)
      expect(originRef('milestone/1.7.0')).toBe('')
      cutAgain('milestone/1.7.0', 'again.txt', { publish: true })

      const again = land('1.7.0')

      expect(again.status).toBe(0)
      expect(again.stdout).toMatch(/pull request\s+done\s+#201 opened as a draft/)
      expect(originRef('milestone/1.7.0')).not.toBe('')
      expect(pushed()).toEqual([])
    })
  })

  describe('once the developer merged the landing, the release order is not asked again: it is what the merge was waiting for', () => {
    it('a release line cut from the working branch after the merge does not keep the line from being retargeted and deleted', () => {
      train()
      ticketPullRequests()
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      git(['fetch', '-q', 'origin'])
      git(['push', '-q', 'origin', 'origin/develop:refs/heads/rc-1.7.0'])

      const second = land('1.7.0')

      expect(second.status).toBe(0)
      expect(second.stderr).toBe('')
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(originRef('rc-1.7.0')).not.toBe('')
      expect(pullRequestBase(stub, 11)).toBe('develop')
      expect(pullRequestBase(stub, 14)).toBe('develop')
      expect(second.stdout).toContain('landed on develop and is deleted')
    })

    it('a milestone that was closed after the merge (the release shipped) does not either', () => {
      train()
      ticketPullRequests()
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      withForge([CLOSED_SIX, milestone('v1.7.0', '2027-01-31', 'closed'), milestone('v1.8.0', '2027-02-28')])

      const second = land('1.7.0')

      expect(second.status).toBe(0)
      expect(second.stderr).toBe('')
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(pullRequestBase(stub, 11)).toBe('develop')
    })

    it('is still asked of a landing that is to be prepared: an earlier milestone that is open refuses it, and nothing is changed', () => {
      withForge([milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31')])
      train()
      const refs = originRefs()

      const first = land('1.7.0')

      expect(first.status).toBe(2)
      expect(first.stderr).toContain('1.6.0 is not released')
      expect(originRefs()).toBe(refs)
      expect(pushed()).toEqual([])
    })
  })

  describe('patches that are on the working branch with no merged pull request are no landing: nothing is deleted on the guess that they are', () => {
    /** What a developer who cherry-picked the commits of the line onto the working branch by hand leaves on origin: the same patches, other ids, no pull request. */
    const cherryPickLine = (): void => {
      git(['fetch', '-q', 'origin'])
      git(['checkout', '-q', '--detach', 'origin/develop'])
      git(['cherry-pick', 'origin/develop..origin/milestone/1.7.0'])
      git(['update-ref', 'refs/heads/cherry', 'HEAD'])
      git(['checkout', '-q', 'develop'])
      // the commits reach the working branch as a merge would bring them: by a fetch, which no hook sees, and a move of the ref
      git(['fetch', '-q', fixture.dir, 'refs/heads/cherry:refs/heads/cherry-tmp'], fixture.repo.originDir)
      git(['update-ref', 'refs/heads/develop', git(['rev-parse', 'cherry-tmp'], fixture.repo.originDir)], fixture.repo.originDir)
      git(['update-ref', '-d', 'refs/heads/cherry-tmp'], fixture.repo.originDir)
      git(['update-ref', '-d', 'refs/heads/cherry'])
    }

    it('opens the landing pull request, leaves the line as it is, and says why: the line is not deleted, and nothing is rebased', () => {
      train()
      cherryPickLine()
      const line = originRef('milestone/1.7.0')
      const refs = originRefs()

      const first = land('1.7.0')

      expect(first.status).toBe(0)
      expect(first.stderr).toBe('')
      expect(first.stdout).toContain('every patch of the line is on develop already, but no merged pull request landed it')
      expect(first.stdout).toMatch(/pull request\s+done\s+#200 opened as a draft/)
      expect(first.stdout).toContain('waits for the merge of #200')
      expect(first.stdout).not.toContain('landed on develop and is deleted')
      expect(originRef('milestone/1.7.0')).toBe(line)
      expect(originRefs()).toBe(refs)
      expect(pushed()).toEqual([])
      expect(pulls().filter((pull) => pull.state === undefined || pull.state === 'OPEN')).toEqual([expect.objectContaining({ number: 200, headRefName: 'milestone/1.7.0', isDraft: true })])

      // once the developer merged that pull request (or closed it, which leaves the line alone), the line is landed like any other
      developerMerges(stub, 200, 'merge')
      const second = land('1.7.0')
      expect(second.status).toBe(0)
      expect(originRef('milestone/1.7.0')).toBe('')
      expect(second.stdout).toContain('landed on develop and is deleted')
    })

    it('never deletes the line when the pull request is closed instead of merged: the next run finds the line, and a draft is opened again', () => {
      train()
      cherryPickLine()
      expect(land('1.7.0').status).toBe(0)
      const state = forgeState(stub)
      writeFileSync(join(stub.dir, 'state.json'), JSON.stringify({ ...state, pullRequests: (state.pullRequests ?? []).map((pull) => (pull.number === 200 ? { ...pull, state: 'CLOSED' } : pull)) }))

      const again = land('1.7.0')

      expect(again.status).toBe(0)
      expect(originRef('milestone/1.7.0')).not.toBe('')
      expect(again.stdout).toMatch(/pull request\s+done\s+#201 opened as a draft/)
      expect(pushed()).toEqual([])
    })
  })

  describe('what happens to the line between what was checked and what is done', () => {
    it('a line that someone pushed to since it was checked is not deleted, and no pull request is moved for a deletion that will not happen', () => {
      train()
      ticketPullRequests()
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      const sha = lateCommit('milestone/1.7.0')
      // the second asking of the pull requests of the run is the one that follows the reading of the line: the push lands in between
      whenListed(stub, { call: listCalls(stub) + 2, moveRef: { ref: 'refs/heads/milestone/1.7.0', sha } })

      const second = land('1.7.0')

      expect(second.status).toBe(1)
      expect(second.stdout).toContain('Line land: milestone/1.7.0 is NOT complete')
      expect(second.stdout).toMatch(/retarget\s+failed\s+milestone\/1\.7\.0 moved on origin since it was checked \(\w{7} to \w{7}\): no pull request was moved, and the line was not deleted/)
      expect(second.stdout).toMatch(/delete\s+skipped\s+not attempted/)
      expect(originRef('milestone/1.7.0')).toBe(sha)
      expect(pullRequestBase(stub, 11)).toBe('milestone/1.7.0')
      expect(pullRequestBase(stub, 14)).toBe('milestone/1.7.0')
      expect(pushed()).toEqual([])
      expect(second.stdout).toContain('sf workflow line land 1.7.0')
    })

    it('a pull request opened into the line since the first reading is retargeted with the others, before the deletion', () => {
      train()
      ticketPullRequests()
      git(['push', '-q', 'origin', 'milestone/1.7.0:refs/heads/feature/1599-late'])
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      whenListed(stub, {
        call: listCalls(stub) + 3,
        openPullRequest: {
          number: 15,
          title: 'Late ticket',
          baseRefName: 'milestone/1.7.0',
          headRefName: 'feature/1599-late',
          headRefOid: originRef('feature/1599-late'),
          isCrossRepository: false,
          isDraft: false,
          url: 'https://github.com/example/lines/pull/15'
        }
      })

      const second = land('1.7.0')

      expect(second.status).toBe(0)
      expect(second.stdout).toMatch(/retarget\s+done\s+#15 goes to develop now/)
      expect(pullRequestBase(stub, 15)).toBe('develop')
      expect(originRef('milestone/1.7.0')).toBe('')
    })

    it('a line that moves after the pull requests were retargeted is not deleted, and the report says that the retargets stay', () => {
      train()
      ticketPullRequests()
      expect(land('1.7.0').status).toBe(0)
      developerMerges(stub, 200, 'merge')
      const sha = lateCommit('milestone/1.7.0')
      // the third asking of the pull requests is the last one before the deletion: the push lands right before it
      whenListed(stub, { call: listCalls(stub) + 3, moveRef: { ref: 'refs/heads/milestone/1.7.0', sha } })

      const second = land('1.7.0')

      expect(second.status).toBe(1)
      expect(second.stdout).toMatch(/retarget\s+done\s+#11/)
      expect(second.stdout).toMatch(/delete\s+failed\s+milestone\/1\.7\.0 moved on origin since it was checked, and was not deleted/)
      expect(second.stdout).toContain('The 2 retargets above are not undone')
      expect(originRef('milestone/1.7.0')).toBe(sha)
      expect(pullRequestBase(stub, 11)).toBe('develop')
      expect(pullRequestBase(stub, 14)).toBe('develop')
    })
  })

  describe('a rule that refuses the push of the final update is named before anything is pushed, whichever way the line is brought up to date', () => {
    it('refuses with sync: merge when a rule restricts updates of the line, wants a pull request or a linear history: exit 2, nothing pushed or opened', async () => {
      await writeProjectManifest({ ...STREAMS, sync: 'merge' })
      train()
      const id = seedRuleset(stub, {
        name: 'lines are reviewed',
        conditions: { ref_name: { include: ['refs/heads/milestone/*'] } },
        rules: [{ type: 'pull_request' }, { type: 'required_linear_history' }]
      })
      const refs = originRefs()

      const run = land('1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain(`milestone/1.7.0 refuses the push of the final update (ruleset ${id} of example/lines: pull_request, ruleset ${id} of example/lines: required_linear_history)`)
      expect(run.stderr).toContain('merge develop into milestone/1.7.0 through a pull request')
      expect(run.stdout).toBe('')
      expect(originRefs()).toBe(refs)
      expect(pushed()).toEqual([])
      expect(pulls()).toEqual([])
    })

    it('does not look at the rules of a line that needs no update: nothing is pushed to it', async () => {
      await writeProjectManifest({ ...STREAMS, sync: 'merge' })
      train()
      expect(land('1.7.0').status).toBe(0)
      seedRuleset(stub, { name: 'lines are reviewed', conditions: { ref_name: { include: ['refs/heads/milestone/*'] } }, rules: [{ type: 'update' }] })
      const callsBefore = ghCalls(stub).length

      const again = land('1.7.0')

      expect(again.status).toBe(0)
      expect(
        ghCalls(stub)
          .slice(callsBefore)
          .filter((call) => call.includes('/rules/branches/'))
      ).toEqual(['GET repos/example/lines/rules/branches/milestone%2F1.7.0'])
      expect(again.stdout).toMatch(/pull request\s+already\s+#200 is open/)
    })
  })

  describe('what reaches a terminal', () => {
    it('shows no escape sequence and no reordering character of a pull request title', () => {
      train()
      ticketPullRequests(`${ESC}[31mred${RLO}evil`)

      const run = land('1.7.0', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('evil')
      expect(run.stdout).not.toContain(ESC)
      expect(run.stdout).not.toContain(RLO)
    })
  })

  describe('arguments', () => {
    it('are checked before git or the ticket tool is asked anything', () => {
      train()
      for (const [args, message] of [
        [['1.7.0', '--timeout', '0'], 'from 1 to 600'],
        [['1.7.0', '--ticket', 'abc'], '--ticket takes the number of a ticket'],
        [['1.7.0', '--stream', 'skylode'], '--stream names the line'],
        [['--stream', 'Not A Stream'], 'is not a stream name'],
        [['1.7.0', '1.8.0'], 'Unexpected argument'],
        [['1.7.0', '--force'], 'Unknown option for `sf workflow line land`: --force']
      ] as const) {
        const run = land(...args)
        expect(run.status).toBe(1)
        expect(run.stderr).toContain(message)
      }
      expect(ghCalls(stub)).toEqual([])
    })

    it('is part of the help of the line commands', () => {
      const run = line('help')
      expect(run.stdout).toContain('sf workflow line land <version|branch>')
    })
  })
})
