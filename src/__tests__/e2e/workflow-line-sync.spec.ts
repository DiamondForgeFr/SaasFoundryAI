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

  const writeProjectManifest = async (lines: Record<string, unknown> = STREAMS, tool: 'github-projects' | 'jira' | 'none' = 'github-projects', patch: Record<string, unknown> = {}) => {
    const { workflow } = workflowConfigFromPreset('solo', tool)
    await writeManifest(fixture.dir, { version: '1.6.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow: { ...workflow, ...patch, lines } } as never)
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

  /** The pull requests show the commit each head has on origin now, as the forge does once a branch is pushed. */
  const refreshPullRequests = (): void => {
    const file = join(stub.dir, 'state.json')
    const state = JSON.parse(readFileSync(file, 'utf8')) as { pullRequests?: Array<{ headRefName: string; headRefOid: string }> }
    for (const pullRequest of state.pullRequests ?? []) pullRequest.headRefOid = originRef(pullRequest.headRefName)
    writeFileSync(file, JSON.stringify(state))
  }

  // #1575: which open branches are the ticket branches of the project follows how it names a ticket
  describe('in key style', () => {
    const key = (projectKey: string) => ({ ticketKey: { style: 'key', projectKey } })

    it('brings a branch named by a key of the project along with its line, and leaves one named by a number', async () => {
      await writeProjectManifest(STREAMS, 'jira', key('PROJ'))
      train()
      commitOn('feature/PROJ-1502-y', 'ticket2.txt', 'milestone/1.7.0')
      git(['fetch', '-q', 'origin'])
      openPullRequests()
      seedPullRequest(stub, { number: 12, baseRefName: 'milestone/1.7.0', headRefName: 'feature/PROJ-1502-y', headRefOid: originRef('feature/PROJ-1502-y') })
      const numbered = originRef('feature/1501-x')

      const run = sf()

      expect(run.status).toBe(0)
      expect(pushed()).toContain('feature/PROJ-1502-y')
      expect(pushed()).not.toContain('feature/1501-x')
      expect(originRef('feature/1501-x')).toBe(numbered)
      expect(isAncestor('milestone/1.7.0', 'feature/PROJ-1502-y')).toBe(true)
    })

    it('refuses a style that does not hold with exit 2, before any call', async () => {
      await writeProjectManifest(STREAMS, 'jira', key('proj'))
      train()
      const refsBefore = originRefs()

      const run = sf()

      expect(run.status).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('workflow.ticketKey.projectKey is not a project key')
      expect([...pushed(), ...gh()]).toEqual([])
      expect(originRefs()).toBe(refsBefore)
    })
  })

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

    // #1513: the pull requests are on the code host, whatever holds the tickets. A project whose tickets are in Jira, or that has no ticket
    // tool, and whose code is on GitHub, keeps its ticket branches on their line as a GitHub Projects one does (it used to refuse them).
    it.each(['jira', 'none'] as const)('restacks the ticket branches of a project whose tickets are not on GitHub (workflow.tool: %s) as it does for one whose tickets are', async (tool) => {
      await writeProjectManifest(STREAMS, tool)
      train()
      openPullRequests()
      const oldTicket = originRef('feature/1501-x')

      const run = sf()

      expect(run.status).toBe(0)
      expect(run.stderr).toBe('')
      expect(run.stdout).not.toContain('open pull requests were not read')
      expect(pushed()).toEqual(expect.arrayContaining(['milestone/1.7.0', 'feature/1501-x', 'milestone/1.8.0', 'feature/1504-z', 'stream/skylode']))
      expect(originRef('feature/1501-x')).not.toBe(oldTicket)
      expect(originCount('milestone/1.7.0..feature/1501-x')).toBe(1)
      expect(originCount('milestone/1.8.0..feature/1504-z')).toBe(1)
      expect(run.stdout).toContain('#11 feature/1501-x')
      expect(gh().filter((call) => call === 'LIST pr')).toHaveLength(1)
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
      // a push under a lease on the commit that was read, and no command to force a line back: a merge only moves a line forward
      expect(run.stdout).toContain('as a fast-forward, with no force, and with the lease of the commit read above')
      expect(run.stdout).not.toContain('git push --force-with-lease')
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

    it('stops at milestone/1.8.0 after milestone/1.7.0 was pushed, and a rerun after the developer fixed it goes on from there, tickets included (L2)', () => {
      train('milestone/1.8.0')
      openPullRequests()
      const oldSeven = originRef('milestone/1.7.0')
      const oldEight = originRef('milestone/1.8.0')
      const oldStream = originRef('stream/skylode')
      const oldTicketOfEight = originRef('feature/1504-z')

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
      // the line is current, but its ticket was cut from the commits it had before the developer rewrote it: it follows them (the reflog of origin/<line> says which)
      expect(again.stdout).toMatch(/milestone\/1\.8\.0\s+restacked\s+already on milestone\/1\.7\.0; 1 ticket branch moved onto it/)
      expect(pushed()).toEqual(['feature/1504-z', 'stream/skylode'])
      expect(originRef('feature/1504-z')).not.toBe(oldTicketOfEight)
      expect(originCount('milestone/1.8.0..feature/1504-z')).toBe(1)
      expect(originCount('milestone/1.7.0..feature/1504-z')).toBe(2)
      expect(originRef('milestone/1.8.0')).not.toBe(oldEight)
      expect(originCount('develop..stream/skylode')).toBe(1)
      expect(again.stdout).not.toContain('Line sync: stopped')

      // and the next run has nothing left to do: the ticket is on the line
      refreshPullRequests()
      const third = sf()
      expect(third.status).toBe(0)
      expect(pushed()).toEqual([])
      expect(third.stdout).toContain('nothing to do')
    })
  })

  describe('L1: a ticket branch that conflicts is left to the developer, and does not stop the line', () => {
    /** develop also writes the file the first ticket adds: that ticket cannot be replayed onto the new line, the line itself can. */
    const ticketConflicts = () => {
      train()
      openPullRequests()
      fixture.repo.commit('ticket1.txt', 'develop\n')
      git(['push', '-q', 'origin', 'develop'])
      git(['fetch', '-q', 'origin'])
    }

    it('pushes the line and every other branch, leaves the ticket where it is, and exits 2 with a command that is valid now', () => {
      ticketConflicts()
      const oldSeven = originRef('milestone/1.7.0')
      const oldTicket = originRef('feature/1501-x')

      const run = sf()

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Line sync: done, but a ticket branch is left for you')
      expect(run.stdout).not.toContain('Line sync: stopped')
      expect(run.stdout).toMatch(/milestone\/1\.7\.0\s+rebased\s+rebased onto develop; 1 left for you \(conflict\)/)
      expect(run.stdout).toContain('Left for you: feature/1501-x (#11) conflicts when replayed onto milestone/1.7.0')
      expect(run.stdout).toContain('ticket1.txt')
      expect(run.stdout).toContain(`git rebase --onto origin/milestone/1.7.0 ${oldSeven}`)
      expect(run.stderr).toContain('1 ticket branch conflicted and was left on the old commits of its line: feature/1501-x')
      // the line moved, so did everything after it, and the ticket did not: it is on the old commits, which origin no longer has under the line
      expect(originRef('milestone/1.7.0')).not.toBe(oldSeven)
      expect(originRef('feature/1501-x')).toBe(oldTicket)
      expect(pushed()).not.toContain('feature/1501-x')
      expect(pushed()).toEqual(expect.arrayContaining(['milestone/1.7.0', 'milestone/1.8.0', 'feature/1504-z', 'stream/skylode']))
      expect(originCount('milestone/1.7.0..milestone/1.8.0')).toBe(1)
      expect(git(['status', '--porcelain'])).toBe('')
      expect(scratchLeft()).toEqual([])
    })

    it('is finished by the command it prints, and the next run has nothing left to do', () => {
      ticketConflicts()
      const oldSeven = originRef('milestone/1.7.0')
      const oldTicket = originRef('feature/1501-x')
      expect(sf().status).toBe(2)

      // as the report says: a branch of its own from what origin has for the ticket, the ticket replayed from the commit it was built on, then the lease
      git(['fetch', '-q', 'origin'])
      git(['checkout', '-q', '-B', 'fix-ticket', 'origin/feature/1501-x'])
      expect(() => git(['rebase', '--onto', 'origin/milestone/1.7.0', oldSeven, 'fix-ticket'])).toThrow()
      writeFileSync(join(fixture.dir, 'ticket1.txt'), 'resolved\n')
      git(['add', 'ticket1.txt'])
      git(['-c', 'core.editor=true', 'rebase', '--continue'])
      git(['push', '-q', `--force-with-lease=refs/heads/feature/1501-x:${oldTicket}`, 'origin', 'fix-ticket:refs/heads/feature/1501-x'])
      git(['checkout', '-q', 'develop'])
      // only the ticket's own commit was replayed: the line's commit is not in it twice
      expect(originCount('milestone/1.7.0..feature/1501-x')).toBe(1)
      refreshPullRequests()

      const again = sf()

      expect(again.status).toBe(0)
      expect(pushed()).toEqual([])
      expect(again.stdout).toContain('nothing to do')
    })

    it('moves the tickets that do not conflict along with the line', () => {
      ticketConflicts()
      commitOn('feature/1506-fine', 'fine.txt', 'milestone/1.7.0')
      seedPullRequest(stub, { number: 16, baseRefName: 'milestone/1.7.0', headRefName: 'feature/1506-fine', headRefOid: originRef('feature/1506-fine') })
      const oldFine = originRef('feature/1506-fine')

      const run = sf()

      expect(run.status).toBe(2)
      expect(originRef('feature/1506-fine')).not.toBe(oldFine)
      expect(originCount('milestone/1.7.0..feature/1506-fine')).toBe(1)
      expect(run.stdout).toMatch(/milestone\/1\.7\.0\s+rebased\s+rebased onto develop, with 1 ticket branch; 1 left for you \(conflict\)/)
    })
  })

  describe('L3: the instructions of a conflict are those of the mode', () => {
    it('merge: says to merge origin/<line before>, commit the merge and push it as a fast-forward, and the rerun goes on from there', async () => {
      await writeProjectManifest({ ...STREAMS, sync: 'merge' })
      train('milestone/1.7.0')
      const oldSeven = originRef('milestone/1.7.0')

      const run = sf()

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Conflict on milestone/1.7.0 (develop merged into it)')
      expect(run.stdout).toContain('git merge origin/develop')
      expect(run.stdout).toContain('git commit (the merge)')
      expect(run.stdout).toContain('git push origin HEAD:milestone/1.7.0')
      expect(run.stdout).not.toContain('git rebase')
      expect(run.stdout).not.toContain('git push --force-with-lease')
      expect(pushed()).toEqual([])

      // as the report says: the line, the line before merged into it, the merge committed, pushed as a fast-forward
      git(['fetch', '-q', 'origin'])
      git(['checkout', '-q', '-B', 'fix-seven', 'origin/milestone/1.7.0'])
      expect(() => git(['merge', 'origin/develop'])).toThrow()
      writeFileSync(join(fixture.dir, 'shared.txt'), 'resolved\n')
      git(['add', 'shared.txt'])
      git(['commit', '--no-edit'])
      git(['push', '-q', 'origin', 'HEAD:milestone/1.7.0'])
      git(['checkout', '-q', 'develop'])
      expect(isAncestor(oldSeven, 'milestone/1.7.0')).toBe(true)

      const again = sf()

      expect(again.status).toBe(0)
      expect(again.stdout).toMatch(/milestone\/1\.7\.0\s+already on develop/)
      expect(pushed()).toEqual(['milestone/1.8.0', 'stream/skylode'])
      expect(isAncestor('milestone/1.7.0', 'milestone/1.8.0')).toBe(true)
    })

    it('rebase: says to rebase from the commit the line was built on, and to continue the rebase', () => {
      train('milestone/1.7.0')

      const run = sf()

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Conflict on milestone/1.7.0 (replayed onto develop)')
      expect(run.stdout).toContain('git rebase')
      expect(run.stdout).toContain('git rebase --continue')
      expect(run.stdout).not.toContain('git merge origin/develop')
    })
  })

  describe('L4: a pull request stacked on a ticket branch goes with it', () => {
    it('moves it with the branch it is stacked on, the base first, so that the stack is still a stack on origin', () => {
      train()
      openPullRequests()
      commitOn('feature/1505-top', 'top.txt', 'feature/1501-x')
      seedPullRequest(stub, { number: 15, baseRefName: 'feature/1501-x', headRefName: 'feature/1505-top', headRefOid: originRef('feature/1505-top') })

      const run = sf()

      expect(run.status).toBe(0)
      expect(pushed()).toEqual(expect.arrayContaining(['feature/1501-x', 'feature/1505-top']))
      expect(isAncestor('milestone/1.7.0', 'feature/1501-x')).toBe(true)
      expect(isAncestor('feature/1501-x', 'feature/1505-top')).toBe(true)
      expect(originCount('feature/1501-x..feature/1505-top')).toBe(1)
      expect(originCount('milestone/1.7.0..feature/1505-top')).toBe(2)
      expect(run.stdout).toContain('#15 feature/1505-top')
      expect(run.stdout).toMatch(/milestone\/1\.7\.0\s+rebased\s+rebased onto develop, with 2 ticket branches/)
    })

    it('lists it as by hand, with the branch it waits for, when the base is not moved', () => {
      train()
      openPullRequests()
      commitOn('feature/1505-top', 'top.txt', 'feature/1501-x')
      seedPullRequest(stub, { number: 15, baseRefName: 'feature/1501-x', headRefName: 'feature/1505-top', headRefOid: originRef('feature/1505-top') })
      fixture.repo.addWorktree('feature/1501-x')
      const base = originRef('feature/1501-x')
      const top = originRef('feature/1505-top')

      const run = sf()

      expect(run.status).toBe(0)
      expect(originRef('feature/1501-x')).toBe(base)
      expect(originRef('feature/1505-top')).toBe(top)
      expect(run.stdout).toContain('#15 feature/1505-top')
      expect(run.stdout).toContain('it is stacked on feature/1501-x, which is not moved with milestone/1.7.0')
    })
  })

  describe("L5: a ticket branch whose worktree is in the middle of a rebase is somebody's work, and is left alone", () => {
    it('lists it as by hand and does not rewrite it, though git itself calls the worktree detached', () => {
      train()
      openPullRequests()
      // the ticket adds fix.txt, which develop also has: rebasing it onto develop by hand stops on a conflict, in the worktree
      commitOn('feature/1503-wt', 'fix.txt', 'milestone/1.7.0', 'ticket\n')
      seedPullRequest(stub, { number: 13, baseRefName: 'milestone/1.7.0', headRefName: 'feature/1503-wt', headRefOid: originRef('feature/1503-wt') })
      const worktree = fixture.repo.addWorktree('feature/1503-wt')
      expect(() => git(['rebase', 'develop'], worktree)).toThrow()
      expect(git(['branch', '--show-current'], worktree)).toBe('')
      const before = originRef('feature/1503-wt')

      const run = sf()

      expect(run.status).toBe(0)
      expect(originRef('feature/1503-wt')).toBe(before)
      expect(pushed()).not.toContain('feature/1503-wt')
      expect(pushed()).toEqual(expect.arrayContaining(['milestone/1.7.0', 'feature/1501-x']))
      expect(run.stdout).toContain('#13 feature/1503-wt')
      expect(run.stdout).toContain(`checked out in a worktree of this clone (${worktree})`)
      // the rebase in progress is still there, as the developer left it
      expect(git(['status', '--porcelain'], worktree)).not.toBe('')
      expect(git(['rev-parse', '--git-path', 'rebase-merge'], worktree)).toContain('rebase-merge')
    })
  })

  describe('S3: only what is named like a ticket branch is rewritten, and not knowing the default branch refuses', () => {
    it('lists a head that is not named like a ticket branch as by hand, and never pushes it', () => {
      train()
      openPullRequests()
      commitOn('dependabot/npm/lodash', 'dep.txt', 'milestone/1.7.0')
      seedPullRequest(stub, { number: 16, baseRefName: 'milestone/1.7.0', headRefName: 'dependabot/npm/lodash', headRefOid: originRef('dependabot/npm/lodash') })
      const bot = originRef('dependabot/npm/lodash')

      const run = sf()

      expect(run.status).toBe(0)
      expect(originRef('dependabot/npm/lodash')).toBe(bot)
      expect(pushed()).not.toContain('dependabot/npm/lodash')
      expect(pushed()).toEqual(expect.arrayContaining(['milestone/1.7.0', 'feature/1501-x']))
      expect(run.stdout).toContain('#16 dependabot/npm/lodash')
      expect(run.stdout).toContain('its name is not that of a ticket branch')
    })

    it('refuses, exit 1, before anything is pushed, when neither this clone nor origin says which branch is the default one', () => {
      train()
      openPullRequests()
      // origin's HEAD is detached: git ls-remote --symref names no default branch, and this clone has none recorded (a recent git records one at
      // fetch, from the HEAD that origin had at the time: forget it, and ask git not to record it again)
      git(['update-ref', '--no-deref', 'HEAD', originRef('develop')], fixture.repo.originDir)
      git(['config', 'remote.origin.followRemoteHEAD', 'never'])
      git(['update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD'])
      const refsBefore = originRefs()

      const run = sf()

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('says which branch is the default branch of origin')
      expect(run.stderr).toContain('git remote set-head origin --auto')
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
      expect(scratchLeft()).toEqual([])
    })

    it('does not need it when nothing is rewritten', () => {
      train()
      openPullRequests()
      expect(sf().status).toBe(0)
      git(['update-ref', '--no-deref', 'HEAD', originRef('develop')], fixture.repo.originDir)
      refreshPullRequests()

      expect(sf().status).toBe(0)
      expect(pushed()).toEqual([])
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

    it('refuses, saying the code is not on GitHub, when neither the tickets nor the code are', async () => {
      await writeProjectManifest(STREAMS, 'jira')
      const elsewhere = 'https://gitlab.example.test/example/lines.git'
      git(['remote', 'set-url', 'origin', elsewhere])
      git(['config', `url.${fixture.repo.originDir}.insteadOf`, elsewhere])
      train()
      openPullRequests()
      const refsBefore = originRefs()

      const run = sf()

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('open pull requests were not read')
      expect(run.stderr).toContain('the code of the project is not on GitHub')
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
      expect(gh().filter((call) => call === 'LIST pr')).toEqual([])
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
