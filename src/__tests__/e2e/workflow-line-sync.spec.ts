import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { spawnSync } from '../helpers/bounded-child'
import { forgeEnv, forgeStub, ghCalls, githubOrigin, hookLog, installOriginHook, seedPullRequest, seedRuleset, setForge, type ForgeStub } from '../helpers/lines-forge-stub'
import { linesRepo, milestone, type LinesRepo } from '../helpers/lines-git-fixture'
import { workflowConfigFromPreset } from '../../prompts/workflow.prompts'
import { writeManifest } from '../../utils'
import type { Milestone } from '../../lines/milestones'

const CLI_ROOT = resolve(__dirname, '../../..')
/** U+202E, which reorders the text after it, and ESC, which starts a terminal sequence: written as code points, so that the source holds none. */
const RLO = String.fromCodePoint(0x202e)
const ESC = String.fromCodePoint(0x1b)

// #1438 (FR-LINES-007) — `sf workflow line sync` through the compiled CLI, on a real repository with a real (bare) origin. The ticket tool is a
// script, GitHub is a stub `gh` (the pull requests and the rulesets) plus a `pre-receive` hook on the origin that refuses a force push on a
// protected ref, and the scratch repository of the sync is made in a temporary directory of the spec's own. No spec reaches GitHub or a real
// origin: what AC-1 to AC-4 say is checked on the refs of the bare origin and on the developer's own clone.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]
const STREAMS = { streams: [{ name: 'skylode', label: 'stream:skylode' }] }

describe('sf workflow line sync through the compiled CLI', () => {
  let fixture: LinesRepo
  let stub: ForgeStub
  let scratchRoot: string
  let hookBaseline = 0
  let ghBaseline = 0

  const writeProjectManifest = async (lines: Record<string, unknown> = STREAMS) => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, { version: '1.6.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow: { ...workflow, lines } } as never)
  }

  /** The workflow CLI of the project: answers `milestone list --state open|closed --json`. `script` runs first. */
  const withForge = (milestones: Milestone[], script = ''): void => {
    const dir = join(fixture.dir, '.claude/skills/sf-workflow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'open.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'open')))
    writeFileSync(join(dir, 'closed.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'closed')))
    writeFileSync(
      join(dir, 'workflow-cli.sh'),
      `#!/usr/bin/env bash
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

  beforeEach(async () => {
    fixture = linesRepo()
    stub = forgeStub()
    scratchRoot = mkdtempSync(join(tmpdir(), 'sf-sync-e2e-tmp-'))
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

  const sf = (...args: string[]) => {
    hookBaseline = hookLog(stub).length
    ghBaseline = ghCalls(stub).length
    return spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'line', 'sync', ...args], { cwd: fixture.dir, encoding: 'utf8', env: cliEnv() })
  }
  /** What the origin saw pushed since the last run of the CLI, as the refs, in the order they arrived. */
  const pushed = (): string[] =>
    hookLog(stub)
      .slice(hookBaseline)
      .map((line) => line.split(' ')[1].replace('refs/heads/', ''))
  const gh = (): string[] => ghCalls(stub).slice(ghBaseline)

  const git = (args: string[], cwd?: string): string => fixture.repo.git(args, cwd)
  const originRef = (branch: string): string => git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], fixture.repo.originDir)
  const originRefs = (): string => git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], fixture.repo.originDir)
  const localHeads = (): string => git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])
  const originFiles = (branch: string): string[] => git(['ls-tree', '-r', '--name-only', `refs/heads/${branch}`], fixture.repo.originDir).split('\n')
  const originCount = (range: string): number => Number(git(['rev-list', '--count', range], fixture.repo.originDir))
  const isAncestor = (older: string, newer: string): boolean => {
    try {
      git(['merge-base', '--is-ancestor', older, newer], fixture.repo.originDir)
      return true
    } catch {
      return false
    }
  }
  const scratchLeft = (): string[] => readdirSync(scratchRoot)

  /** Commits `file` on `branch` (created from `from` when given), pushes it, and leaves the checkout on develop. */
  const commitOn = (branch: string, file: string, from?: string, content?: string): string => {
    if (from === undefined) git(['checkout', '-q', branch])
    else git(['checkout', '-q', '-b', branch, from])
    const made = fixture.repo.commit(file, content)
    git(['push', '-q', 'origin', branch])
    git(['checkout', '-q', 'develop'])
    return made
  }

  /**
   * The lines of a project that cut 1.7.0 and 1.8.0 early, with the work that has moved on since:
   * rc-1.6.0 at the base; milestone/1.7.0 (seven.txt) and milestone/1.8.0 (eight.txt) on it; stream/skylode (stream.txt); one ticket on each milestone line;
   * then develop takes fix.txt. `conflictOn` makes the commit of that line write shared.txt, which develop's fix also writes.
   */
  const train = (conflictOn?: 'milestone/1.7.0' | 'milestone/1.8.0') => {
    fixture.repo.commit('shared.txt', 'base\n')
    git(['push', '-q', 'origin', 'develop'])
    fixture.pushed('rc-1.6.0')
    commitOn('milestone/1.7.0', conflictOn === 'milestone/1.7.0' ? 'shared.txt' : 'seven.txt', 'develop', conflictOn === 'milestone/1.7.0' ? 'seven\n' : undefined)
    commitOn('milestone/1.8.0', conflictOn === 'milestone/1.8.0' ? 'shared.txt' : 'eight.txt', 'milestone/1.7.0', conflictOn === 'milestone/1.8.0' ? 'eight\n' : undefined)
    commitOn('stream/skylode', 'stream.txt', 'develop')
    commitOn('feature/1501-x', 'ticket1.txt', 'milestone/1.7.0')
    commitOn('feature/1504-z', 'ticket4.txt', 'milestone/1.8.0')
    fixture.repo.commit('fix.txt')
    if (conflictOn !== undefined) fixture.repo.commit('shared.txt', 'develop\n')
    git(['push', '-q', 'origin', 'develop'])
    git(['fetch', '-q', 'origin'])
  }
  const openPullRequests = (): void => {
    seedPullRequest(stub, { number: 11, baseRefName: 'milestone/1.7.0', headRefName: 'feature/1501-x', headRefOid: originRef('feature/1501-x') })
    seedPullRequest(stub, { number: 14, baseRefName: 'milestone/1.8.0', headRefName: 'feature/1504-z', headRefOid: originRef('feature/1504-z') })
  }

  describe('AC-1: each line goes onto the line before it, nearest first, with its open ticket branches', () => {
    it('rebases milestone +1, then milestone +2 on the new milestone +1, then the stream, and moves the tickets; develop and the release line are never written', () => {
      train()
      openPullRequests()
      // the developer's own work: a local commit on the milestone line that origin does not have
      git(['checkout', '-q', 'milestone/1.7.0'])
      fixture.repo.commit('mine.txt')
      git(['checkout', '-q', 'develop'])
      const refsBefore = originRefs()
      const localBefore = localHeads()
      const develop = originRef('develop')
      const release = originRef('rc-1.6.0')
      const oldSeven = originRef('milestone/1.7.0')

      const run = sf()

      expect(run.status).toBe(0)
      expect(run.stderr).toBe('')
      // the order of the pushes: the line and its ticket together, then the next line with its ticket, then the stream
      const order = pushed()
      expect(order.slice(0, 2).sort()).toEqual(['feature/1501-x', 'milestone/1.7.0'])
      expect(order.slice(2, 4).sort()).toEqual(['feature/1504-z', 'milestone/1.8.0'])
      expect(order.slice(4)).toEqual(['stream/skylode'])
      // what origin has now: develop's fix under every line, each line's own commit once, the tickets on top of their line
      expect(originRef('milestone/1.7.0')).not.toBe(oldSeven)
      expect(originCount('develop..milestone/1.7.0')).toBe(1)
      expect(originFiles('milestone/1.7.0')).toEqual(expect.arrayContaining(['fix.txt', 'seven.txt']))
      expect(originCount('milestone/1.7.0..milestone/1.8.0')).toBe(1)
      expect(originFiles('milestone/1.8.0')).toEqual(expect.arrayContaining(['fix.txt', 'seven.txt', 'eight.txt']))
      expect(originCount('milestone/1.7.0..feature/1501-x')).toBe(1)
      expect(originCount('milestone/1.8.0..feature/1504-z')).toBe(1)
      expect(originCount('develop..stream/skylode')).toBe(1)
      expect(isAncestor('milestone/1.7.0', 'milestone/1.8.0')).toBe(true)
      // never written: the working branch, the release line, and a branch no line has to do with
      expect(originRef('develop')).toBe(develop)
      expect(originRef('rc-1.6.0')).toBe(release)
      const untouched = (refs: string): string[] => refs.split('\n').filter((line) => /refs\/heads\/(develop|rc-1\.6\.0|feature\/1433-find-the-lines) /.test(line))
      expect(untouched(originRefs())).toHaveLength(3)
      expect(untouched(originRefs())).toEqual(untouched(refsBefore))
      // the developer's clone: no local branch moved (the one with unpushed work included), the checkout is where it was and clean
      expect(localHeads()).toBe(localBefore)
      expect(git(['branch', '--show-current'])).toBe('develop')
      expect(git(['status', '--porcelain'])).toBe('')
      // the remote-tracking refs say what origin has, and nothing of the sync is left behind
      expect(git(['rev-parse', 'refs/remotes/origin/milestone/1.7.0'])).toBe(originRef('milestone/1.7.0'))
      expect(git(['rev-parse', 'refs/remotes/origin/feature/1501-x'])).toBe(originRef('feature/1501-x'))
      expect(git(['for-each-ref', 'refs/sf-line-sync'])).toBe('')
      expect(scratchLeft()).toEqual([])
      // the report: the plan came first, the outcome of each line after, and what a person does next
      expect(run.stdout).toContain('Line sync: rebase')
      expect(run.stdout.indexOf('Rewrites on origin')).toBeGreaterThan(-1)
      expect(run.stdout.indexOf('Rewrites on origin')).toBeLessThan(run.stdout.indexOf('Line sync: done'))
      expect(run.stdout).toContain('rc-1.6.0')
      expect(run.stdout).toMatch(/rc-1\.6\.0\s+release line, never rewritten/)
      expect(run.stdout).toMatch(/develop\s+working branch, never rewritten/)
      expect(run.stdout).toMatch(/milestone\/1\.7\.0\s+rebase onto develop/)
      expect(run.stdout).toMatch(/milestone\/1\.8\.0\s+rebase onto milestone\/1\.7\.0/)
      expect(run.stdout).toMatch(/stream\/skylode\s+rebase onto develop/)
      expect(run.stdout).toContain('#11 feature/1501-x')
      expect(run.stdout).toContain('--force-with-lease')
      expect(run.stdout).toContain('Other clones')
      expect(run.stdout).toMatch(/milestone\/1\.7\.0\s+rebased\s+rebased onto develop, with 1 ticket branch/)
      expect(run.stdout).toContain(`git push --force-with-lease=refs/heads/milestone/1.7.0:${originRef('milestone/1.7.0')} origin ${oldSeven}:refs/heads/milestone/1.7.0`)
      expect(run.stdout).toContain('your local milestone/1.7.0 holds 1 commit that origin does not have')
      // the pull requests were listed once, and nothing was written on the forge
      expect(gh().filter((call) => call === 'LIST pr')).toHaveLength(1)
      expect(gh().filter((call) => /^(POST|PUT|DELETE|PATCH) /.test(call))).toEqual([])
    })

    it('says "already" for every line on a second run, pushes nothing and exits 0', () => {
      train()
      openPullRequests()
      expect(sf().status).toBe(0)
      const refs = originRefs()
      // the pull requests now show the heads the first run pushed
      expect(pushed().length).toBeGreaterThan(0)

      const again = sf()

      expect(again.status).toBe(0)
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refs)
      expect(again.stdout).toMatch(/milestone\/1\.7\.0\s+already on develop/)
      expect(again.stdout).toMatch(/milestone\/1\.8\.0\s+already on milestone\/1\.7\.0/)
      expect(again.stdout).toMatch(/stream\/skylode\s+already on develop/)
      expect(again.stdout).toContain('nothing to do')
      expect(scratchLeft()).toEqual([])
    })

    it('starts only from what origin has: a line that exists in this clone only is refused, exit 2, and nothing is pushed', () => {
      train()
      openPullRequests()
      git(['push', '-q', 'origin', '--delete', 'stream/skylode'])
      git(['fetch', '-q', '--prune', 'origin'])

      const run = sf()

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('stream/skylode exists in this clone only')
      expect(run.stderr).toContain('git push -u origin stream/skylode')
      expect(pushed()).toEqual([])
    })
  })

  describe('AC-2: the plan is printed before anything is rewritten, and --dry-run stops there', () => {
    it('prints the plan, rewrites nothing, pushes nothing and creates no scratch repository', async () => {
      train()
      openPullRequests()
      const refsBefore = originRefs()
      const localBefore = localHeads()
      const manifestBytes = readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')

      const run = sf('--dry-run')

      expect(run.status).toBe(0)
      expect(run.stderr).toBe('')
      expect(run.stdout).toMatch(/milestone\/1\.7\.0\s+rebase onto develop/)
      expect(run.stdout).toMatch(/milestone\/1\.8\.0\s+rebase onto milestone\/1\.7\.0/)
      expect(run.stdout).toContain('#11 feature/1501-x')
      expect(run.stdout).toContain('Rewrites on origin')
      expect(run.stdout).toContain('Dry run: nothing was rebased, merged or pushed.')
      expect(run.stdout).not.toContain('Line sync: done')
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
      expect(localHeads()).toBe(localBefore)
      expect(git(['for-each-ref', 'refs/sf-line-sync'])).toBe('')
      expect(scratchLeft()).toEqual([])
      expect(readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')).toBe(manifestBytes)
      expect(gh().filter((call) => !call.startsWith('GET ') && call !== 'LIST pr')).toEqual([])
    })
  })

  describe('AC-3: sync merge', () => {
    it('merges the line before into each line, pushes fast-forward only and moves no ticket branch', async () => {
      await writeProjectManifest({ ...STREAMS, sync: 'merge' })
      train()
      openPullRequests()
      const oldRefs = { seven: originRef('milestone/1.7.0'), eight: originRef('milestone/1.8.0'), stream: originRef('stream/skylode'), ticket: originRef('feature/1501-x') }

      const run = sf()

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Line sync: merge')
      expect(pushed()).toEqual(['milestone/1.7.0', 'milestone/1.8.0', 'stream/skylode'])
      // a merge commit with the line before as second parent, on top of what the line had: a fast-forward of origin's ref
      expect(git(['rev-list', '--parents', '-n', '1', 'refs/heads/milestone/1.7.0'], fixture.repo.originDir).split(' ')).toHaveLength(3)
      expect(isAncestor(oldRefs.seven, 'milestone/1.7.0')).toBe(true)
      expect(isAncestor(oldRefs.eight, 'milestone/1.8.0')).toBe(true)
      expect(isAncestor(oldRefs.stream, 'stream/skylode')).toBe(true)
      expect(isAncestor('develop', 'milestone/1.7.0')).toBe(true)
      expect(isAncestor('milestone/1.7.0', 'milestone/1.8.0')).toBe(true)
      expect(isAncestor('develop', 'stream/skylode')).toBe(true)
      expect(originRef('feature/1501-x')).toBe(oldRefs.ticket)
      expect(run.stdout).not.toContain('--force-with-lease')
      expect(gh().filter((call) => call === 'LIST pr')).toEqual([])
    })
  })

  describe('AC-4: a conflict stops the cascade at that line and names it', () => {
    it('stops at milestone/1.7.0 with exit 2, names the file, the commit and the line, and pushes nothing', () => {
      train('milestone/1.7.0')
      openPullRequests()
      const refsBefore = originRefs()

      const run = sf()

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Line sync: stopped')
      expect(run.stdout).toContain('Conflict on milestone/1.7.0 (replayed onto develop)')
      expect(run.stdout).toContain('shared.txt')
      expect(run.stdout).toContain('chore: shared.txt')
      expect(run.stdout).toMatch(/milestone\/1\.8\.0\s+not tried/)
      expect(run.stdout).toMatch(/stream\/skylode\s+not tried/)
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
      expect(git(['status', '--porcelain'])).toBe('')
      expect(scratchLeft()).toEqual([])
    })

    it('stops at milestone/1.8.0 after milestone/1.7.0 was pushed, and a rerun after the developer fixed it goes on from there', () => {
      train('milestone/1.8.0')
      openPullRequests()
      const oldSeven = originRef('milestone/1.7.0')
      const oldEight = originRef('milestone/1.8.0')
      const oldStream = originRef('stream/skylode')

      const run = sf()

      expect(run.status).toBe(2)
      expect(run.stdout).toMatch(/milestone\/1\.7\.0\s+rebased/)
      expect(run.stdout).toContain('Conflict on milestone/1.8.0 (replayed onto milestone/1.7.0)')
      expect(run.stdout).toContain('shared.txt')
      expect(run.stdout).toMatch(/stream\/skylode\s+not tried/)
      // what was pushed before the conflict stays; nothing after it was touched
      expect(pushed().sort()).toEqual(['feature/1501-x', 'milestone/1.7.0'])
      expect(originRef('milestone/1.7.0')).not.toBe(oldSeven)
      expect(originRef('milestone/1.8.0')).toBe(oldEight)
      expect(originRef('stream/skylode')).toBe(oldStream)
      expect(git(['status', '--porcelain'])).toBe('')

      // the developer replays milestone/1.8.0 onto the new milestone/1.7.0 by hand, as the report says, and pushes it with a lease
      git(['fetch', '-q', 'origin'])
      git(['checkout', '-q', '-B', 'fix-eight', 'origin/milestone/1.8.0'])
      expect(() => git(['rebase', '--onto', 'origin/milestone/1.7.0', oldSeven, 'fix-eight'])).toThrow()
      writeFileSync(join(fixture.dir, 'shared.txt'), 'resolved\n')
      git(['add', 'shared.txt'])
      git(['-c', 'core.editor=true', 'rebase', '--continue'])
      git(['push', '-q', `--force-with-lease=refs/heads/milestone/1.8.0:${oldEight}`, 'origin', 'fix-eight:refs/heads/milestone/1.8.0'])
      git(['checkout', '-q', 'develop'])

      const again = sf()

      expect(again.status).toBe(0)
      expect(again.stdout).toMatch(/milestone\/1\.7\.0\s+already on develop/)
      expect(again.stdout).toMatch(/milestone\/1\.8\.0\s+already on milestone\/1\.7\.0/)
      expect(pushed()).toEqual(['stream/skylode'])
      expect(originCount('develop..stream/skylode')).toBe(1)
    })
  })

  describe('NFR-LINES-003: what is never written, and what refuses first', () => {
    it('never writes the release line, and warns when the working branch lacks a fix that only the release line has', () => {
      train()
      openPullRequests()
      commitOn('rc-1.6.0', 'hotfix.txt')
      git(['fetch', '-q', 'origin'])
      const release = originRef('rc-1.6.0')
      const develop = originRef('develop')

      const run = sf()

      expect(run.status).toBe(0)
      expect(originRef('rc-1.6.0')).toBe(release)
      expect(originRef('develop')).toBe(develop)
      expect(pushed()).not.toEqual(expect.arrayContaining(['rc-1.6.0']))
      expect(pushed()).not.toEqual(expect.arrayContaining(['develop']))
      expect(run.stdout).toContain('rc-1.6.0 holds 1 commit that develop lacks')
      expect(run.stdout).toContain('this command never writes either of them')
      expect(run.stdout).toMatch(/develop\s+working branch, never rewritten; lacks 1 commit of rc-1\.6\.0/)
    })

    it('refuses before any push, exit 2, when a rule refuses force pushes on a line that would be rebased', () => {
      train()
      openPullRequests()
      seedRuleset(stub, { name: 'No force on milestones', conditions: { ref_name: { include: ['refs/heads/milestone/**'] } }, rules: [{ type: 'non_fast_forward' }] })
      const refsBefore = originRefs()

      const run = sf()

      expect(run.status).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('refuses force pushes')
      expect(run.stderr).toContain('No force on milestones')
      expect(run.stderr).toContain('sync to merge')
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
      expect(scratchLeft()).toEqual([])
    })

    it('does not look at the rules for a merge: it never forces', async () => {
      await writeProjectManifest({ ...STREAMS, sync: 'merge' })
      train()
      seedRuleset(stub, { name: 'No force on milestones', conditions: { ref_name: { include: ['refs/heads/milestone/**'] } }, rules: [{ type: 'non_fast_forward' }] })

      const run = sf()

      expect(run.status).toBe(0)
      expect(pushed()).toEqual(['milestone/1.7.0', 'milestone/1.8.0', 'stream/skylode'])
    })
  })

  describe('the ticket branches a sync leaves to the developer (D3)', () => {
    it('lists a head in a fork and a branch checked out in a worktree as by hand, and moves neither', () => {
      train()
      openPullRequests()
      commitOn('feature/1503-wt', 'wt.txt', 'milestone/1.7.0')
      commitOn('feature/1502-fork', 'fork.txt', 'milestone/1.7.0')
      seedPullRequest(stub, { number: 13, baseRefName: 'milestone/1.7.0', headRefName: 'feature/1503-wt', headRefOid: originRef('feature/1503-wt') })
      seedPullRequest(stub, { number: 12, baseRefName: 'milestone/1.7.0', headRefName: 'feature/1502-fork', headRefOid: originRef('feature/1502-fork'), isCrossRepository: true })
      const worktree = fixture.repo.addWorktree('feature/1503-wt')
      const wt = originRef('feature/1503-wt')
      const fork = originRef('feature/1502-fork')

      const run = sf()

      expect(run.status).toBe(0)
      expect(originRef('feature/1503-wt')).toBe(wt)
      expect(originRef('feature/1502-fork')).toBe(fork)
      expect(pushed()).toEqual(expect.not.arrayContaining(['feature/1503-wt', 'feature/1502-fork']))
      expect(pushed()).toEqual(expect.arrayContaining(['feature/1501-x']))
      expect(run.stdout).toContain('by hand')
      expect(run.stdout).toContain('#13 feature/1503-wt')
      expect(run.stdout).toContain(`checked out in a worktree of this clone (${worktree})`)
      expect(run.stdout).toContain('#12 feature/1502-fork')
      expect(run.stdout).toContain('its head is in a fork')
      // the worktree itself is untouched
      expect(git(['rev-parse', 'HEAD'], worktree)).toBe(wt)
      expect(git(['status', '--porcelain'], worktree)).toBe('')
    })
  })

  describe('what it cannot tell, it does not do (exit 1)', () => {
    it('refuses when the milestones cannot be read: the order of the milestone lines is not confirmed', () => {
      train()
      openPullRequests()
      withForge(TRAIN, 'echo "the ticket tool is down" >&2\nexit 1')
      const refsBefore = originRefs()

      const run = sf()

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('The order of the milestone lines is not confirmed')
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
    })

    it('refuses when the open pull requests cannot be read: the tickets of a rebased line would be left on the old line', () => {
      train()
      openPullRequests()
      setForge(stub, { fail: 'pr-list' })
      const refsBefore = originRefs()

      const run = sf()

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('open pull requests were not read')
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
      expect(scratchLeft()).toEqual([])
    })

    it('refuses an argument it does not know, and a line name it was not asked for, exit 1', () => {
      expect(sf('--force').status).toBe(1)
      const named = sf('milestone/1.7.0')
      expect(named.status).toBe(1)
      expect(named.stderr).toContain('takes no line name')
      expect(sf('--timeout', '0').status).toBe(1)
    })
  })

  describe('the text of the forge reaches the terminal as plain text', () => {
    it('prints a title with an escape sequence and a bidirectional control as "?"', () => {
      train()
      seedPullRequest(stub, {
        number: 11,
        baseRefName: 'milestone/1.7.0',
        headRefName: 'feature/1501-x',
        headRefOid: originRef('feature/1501-x'),
        title: `${ESC}[31mred${ESC}[0m ${RLO}evil`
      })

      const run = sf('--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('?[31mred?[0m ?evil')
      expect(run.stdout).not.toContain(ESC)
      expect(run.stdout).not.toContain(RLO)
      expect(run.stderr).not.toContain(ESC)
    })
  })
})
