import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { spawnSync } from '../helpers/bounded-child'
import { forgeEnv, forgeStub, ghCalls, githubOrigin, hookLog, installOriginHook, pullRequestBase, seedPullRequest, setForge, type ForgeStub } from '../helpers/lines-forge-stub'
import { linesRepo, milestone, type LinesRepo } from '../helpers/lines-git-fixture'
import { workflowConfigFromPreset } from '../../prompts/workflow.prompts'
import { writeManifest } from '../../utils'
import { patchIdsOf } from '../../lines/move-git'
import type { Milestone } from '../../lines/milestones'

const CLI_ROOT = resolve(__dirname, '../../..')

// #1439 (FR-LINES-008) — `sf workflow line move` through the compiled CLI, on a real repository with a real (bare) origin. The ticket tool is a script (the facts of the
// ticket, the milestone it sets, the pull request it opens), GitHub is a stub `gh` (the base of a pull request) plus a `pre-receive` hook on the origin that logs what
// is pushed, and the scratch repository and the worktree of the move are made in a temporary directory of the spec's own. What AC-1 to AC-3 say is checked on the
// refs of the bare origin, on the forge's state, on what the ticket tool was asked, and on the developer's own clone.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]

describe('sf workflow line move through the compiled CLI', () => {
  let fixture: LinesRepo
  let stub: ForgeStub
  let scratchRoot: string
  let toolDir: string
  let hookBaseline = 0
  let ghBaseline = 0

  const writeProjectManifest = async (patch: Record<string, unknown> = {}) => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, { version: '1.6.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow: { ...workflow, ...patch } } as never)
  }

  /**
   * The workflow CLI of the project, as a script: the open and closed milestones, the facts of ticket 42 (`facts.json`), where the work of ticket 42 is
   * (`presence.txt`, one `<branch> <exit code>` per line), and a log of what it was asked to change (`calls.log`). `create-pr` also logs where it was run from.
   */
  const writeTool = (milestones: Milestone[]): void => {
    toolDir = join(fixture.dir, '.claude/skills/sf-workflow')
    mkdirSync(toolDir, { recursive: true })
    writeFileSync(join(toolDir, 'open.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'open')))
    writeFileSync(join(toolDir, 'closed.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'closed')))
    writeFileSync(join(toolDir, 'presence.txt'), '')
    writeFileSync(
      join(toolDir, 'workflow-cli.sh'),
      `#!/usr/bin/env bash
here="$(cd "$(dirname "$0")" && pwd)"
# the one call a spec wants to fail, by how it starts, and what it says
[ -f "$here/fail.txt" ] && case "$*" in "$(cat "$here/fail.txt")"*) { cat "$here/fail-words.txt" 2>/dev/null || echo "the tool refused"; } >&2; exit "$(cat "$here/fail-code.txt" 2>/dev/null || echo 1)" ;; esac
case "$*" in
  "milestone list --state open --json") cat "$here/open.json"; exit 0 ;;
  "milestone list --state closed --json") cat "$here/closed.json"; exit 0 ;;
esac
case "$1" in
  ticket-facts) cat "$here/facts.json" ;;
  work-present)
    # what it was asked, and the merged pull requests it was handed (the file is the caller's, removed when the move is over)
    echo "$3 $4 $(cat "$5" 2>/dev/null)" >> "$here/presence.log"
    code=$(awk -v b="$3" '$1 == b {print $2}' "$here/presence.txt")
    exit "\${code:-1}" ;;
  milestone) echo "milestone $2 $3 $4 line-move=\${SF_WORKFLOW_LINE_MOVE:-}" >> "$here/calls.log" ;;
  update-status)
    echo "update-status $2 $3 branch=$(git branch --show-current)" >> "$here/calls.log"
    # what the guards of AI Testing do with the checkout they run in (the pushed-commits guard): a detached HEAD refuses, and so does a checkout that is not on a branch of the ticket
    git symbolic-ref -q HEAD >/dev/null || { echo "✗ Ticket #$2 cannot enter 'AI Testing': HEAD is detached, so no branch holds the work." >&2; exit 2; }
    case "$(git branch --show-current)" in feature/$2-*) ;; *) echo "✗ Ticket #$2 cannot enter 'AI Testing': origin holds several branches of #$2 and no worktree here says which one has the work." >&2; exit 2 ;; esac
    [ -f "$here/refuse-update-status" ] && { cat "$here/refuse-update-status" >&2; exit 2; }
    exit 0 ;;
  get-ticket) printf '{"number":"%s","state":"%s"}\\n' "$2" "$(cat "$here/issue-state.txt" 2>/dev/null || echo OPEN)" ;;
  comment) echo "comment $2" >> "$here/calls.log"; cp "$3" "$here/comment.md" ;;
  create-pr)
    echo "create-pr $*" >> "$here/calls.log"
    echo "create-pr-head $(git rev-parse HEAD) branch=$(git branch --show-current) detached=$(git symbolic-ref -q HEAD >/dev/null && echo no || echo yes) dir=$(pwd -P)" >> "$here/calls.log"
    echo "https://github.com/example/lines/pull/61" ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
`
    )
    chmodSync(join(toolDir, 'workflow-cli.sh'), 0o755)
  }

  interface Facts {
    ticket?: Record<string, unknown>
    open?: Array<Record<string, unknown>>
    merged?: Array<Record<string, unknown>>
    children?: Array<Record<string, unknown>>
  }
  const setFacts = (facts: Facts): void => {
    writeFileSync(
      join(toolDir, 'facts.json'),
      JSON.stringify({
        ticket: { number: '42', title: 'Add the thing', state: 'open', status: 'In progress', issueType: 'sf-task', milestone: 'v1.7.0', labels: [], ...facts.ticket },
        openPullRequests: facts.open ?? [],
        mergedPullRequests: facts.merged ?? [],
        children: facts.children ?? []
      })
    )
  }
  const setPresence = (verdicts: Record<string, number>): void => {
    writeFileSync(
      join(toolDir, 'presence.txt'),
      Object.entries(verdicts)
        .map(([branch, code]) => `${branch} ${code}`)
        .join('\n')
    )
  }
  const calls = (): string[] => {
    try {
      return readFileSync(join(toolDir, 'calls.log'), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  beforeEach(async () => {
    fixture = linesRepo()
    stub = forgeStub()
    scratchRoot = mkdtempSync(join(tmpdir(), 'sf-move-e2e-tmp-'))
    githubOrigin(fixture.repo.git, fixture.repo.originDir)
    installOriginHook(stub, fixture.repo.originDir)
    await writeProjectManifest()
    writeTool(TRAIN)
    setFacts({})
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
    return spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'line', 'move', ...args], { cwd: fixture.dir, encoding: 'utf8', env: cliEnv() })
  }
  /** What the origin saw pushed since the last run of the CLI, as the refs, in the order they arrived. */
  const pushed = (): string[] =>
    hookLog(stub)
      .slice(hookBaseline)
      .map((line) => `${line.split(' ')[0]} ${line.split(' ')[1].replace('refs/heads/', '')}`)
  const gh = (): string[] => ghCalls(stub).slice(ghBaseline)

  const git = (args: string[], cwd?: string): string => fixture.repo.git(args, cwd)
  const originRef = (branch: string): string => git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], fixture.repo.originDir)
  const originRefs = (): string => git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], fixture.repo.originDir)
  const originHas = (branch: string): boolean => git(['for-each-ref', `refs/heads/${branch}`], fixture.repo.originDir) !== ''
  const originFiles = (branch: string): string[] => git(['ls-tree', '-r', '--name-only', `refs/heads/${branch}`], fixture.repo.originDir).split('\n')
  const localHeads = (): string => git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])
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

  /** milestone/1.7.0 (seven.txt) on develop, milestone/1.8.0 (eight.txt) on it: the lines of a project that cut both early. Everything is pushed and fetched. */
  const lines = (): void => {
    fixture.repo.commit('shared.txt', 'base\n')
    git(['push', '-q', 'origin', 'develop'])
    commitOn('milestone/1.7.0', 'seven.txt', 'develop')
    commitOn('milestone/1.8.0', 'eight.txt', 'milestone/1.7.0')
    git(['fetch', '-q', 'origin'])
  }
  const patchOf = (commit: string): string => patchIdsOf(fixture.dir, git(['log', '-1', '-p', '--format=commit %H', commit]), { env: fixture.env })?.[0]?.[0] ?? ''

  describe('AC-1: an open pull request into milestone/1.7.0, moved to 1.8.0, is retargeted and the milestone is set', () => {
    const openOnSeven = (): void => {
      lines()
      const head = commitOn('feature/42-thing', 'ticket.txt', 'milestone/1.7.0')
      git(['fetch', '-q', 'origin'])
      seedPullRequest(stub, { number: 60, baseRefName: 'milestone/1.7.0', headRefName: 'feature/42-thing', headRefOid: head, isDraft: true })
      setFacts({
        open: [
          { number: 60, title: 'feat(#42): add the thing', head: 'feature/42-thing', base: 'milestone/1.7.0', draft: true, crossRepository: false, url: 'https://github.com/example/lines/pull/60' }
        ]
      })
    }

    it('retargets the pull request to milestone/1.8.0, reads the base back from the forge, sets the milestone, and pushes nothing', () => {
      openOnSeven()
      const refsBefore = originRefs()
      const localBefore = localHeads()

      const run = sf('42', '1.8.0')

      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' })
      expect(pullRequestBase(stub, 60)).toBe('milestone/1.8.0')
      expect(gh()).toEqual(['VIEW pr 60', 'EDIT pr 60', 'VIEW pr 60'])
      // the ticket is in the milestone, asked by the command and not by a person: `milestone assign` is told, so that it does not warn
      expect(calls()).toEqual(['milestone assign 42 v1.8.0 line-move=1', 'comment 42'])
      expect(readFileSync(join(toolDir, 'comment.md'), 'utf8')).toContain('Moved from v1.7.0 to v1.8.0 with `sf workflow line move`.')
      // nothing is pushed or rewritten, and the developer's clone is where it was
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
      expect(localHeads()).toBe(localBefore)
      expect(git(['branch', '--show-current'])).toBe('develop')
      expect(git(['status', '--porcelain'])).toBe('')
      expect(scratchLeft()).toEqual([])
      // the plan came first, then the outcome of each step
      expect(run.stdout).toContain('Line move: #42 to v1.8.0')
      expect(run.stdout.indexOf('case      the open pull request is retargeted to the new line')).toBeLessThan(run.stdout.indexOf('done'))
      expect(run.stdout).toMatch(/retarget\s+done\s+pull request #60 now goes into milestone\/1\.8\.0 \(read back from the forge\)/)
      expect(run.stdout).toMatch(/milestone\s+done\s+#42 is in v1\.8\.0/)
    })

    it('says "already" for every step on a second run, and writes nothing', () => {
      openOnSeven()
      expect(sf('42', '1.8.0').status).toBe(0)
      setFacts({
        ticket: { milestone: 'v1.8.0' },
        open: [
          { number: 60, title: 'feat(#42): add the thing', head: 'feature/42-thing', base: 'milestone/1.8.0', draft: true, crossRepository: false, url: 'https://github.com/example/lines/pull/60' }
        ]
      })
      const before = calls().length

      const again = sf('42', '1.8.0')

      expect(again.status).toBe(0)
      // the pull request goes into the line already: there is no retarget to make, and the forge is not asked
      expect(gh()).toEqual([])
      expect(calls().slice(before)).toEqual(['comment 42'])
      expect(again.stdout).toContain('case      only the milestone changes: there is no work to move')
      expect(again.stdout).not.toContain('retarget')
      expect(again.stdout).toMatch(/milestone\s+already\s+#42 is in v1\.8\.0 already/)
    })

    it('with --dry-run prints the plan and changes nothing', () => {
      openOnSeven()

      const run = sf('42', '1.8.0', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('(dry run)')
      expect(run.stdout).toContain('Dry run: nothing was retargeted, pushed, opened or written.')
      expect(pullRequestBase(stub, 60)).toBe('milestone/1.7.0')
      expect(gh()).toEqual([])
      expect(calls()).toEqual([])
      expect(pushed()).toEqual([])
    })

    it('does not set the milestone when the forge did not take the retarget: the work comes first, and the report says what is in place', () => {
      openOnSeven()
      setForge(stub, { fail: 'pr-edit-ignored' })

      const run = sf('42', '1.8.0')

      expect(run.status).toBe(1)
      expect(pullRequestBase(stub, 60)).toBe('milestone/1.7.0')
      expect(calls()).toEqual([])
      expect(run.stdout).toContain('Line move: #42 is NOT completely moved to v1.8.0')
      expect(run.stdout).toMatch(/retarget\s+failed\s+pull request #60 was asked to go to milestone\/1\.8\.0, but the forge says its base is milestone\/1\.7\.0/)
      expect(run.stdout).toMatch(/milestone\s+skipped\s+not attempted: retarget failed/)
      expect(run.stdout).toContain('Every step is idempotent: run sf workflow line move 42 1.8.0 again')
    })

    it('refuses a pull request that carries the commits of the later line it was cut from, to an earlier line: nothing is changed, the rebase is printed', () => {
      lines()
      // cut from milestone/1.8.0, which holds eight.txt over 1.7.0: a pull request into 1.7.0 would show that commit as well
      const head = commitOn('feature/42-thing', 'ticket.txt', 'milestone/1.8.0')
      git(['fetch', '-q', 'origin'])
      seedPullRequest(stub, { number: 60, baseRefName: 'milestone/1.8.0', headRefName: 'feature/42-thing', headRefOid: head, isDraft: true })
      setFacts({
        ticket: { milestone: 'v1.8.0' },
        open: [
          { number: 60, title: 'feat(#42): add the thing', head: 'feature/42-thing', base: 'milestone/1.8.0', draft: true, crossRepository: false, url: 'https://github.com/example/lines/pull/60' }
        ]
      })
      const refsBefore = originRefs()

      const run = sf('42', '1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain(`git rebase --onto origin/milestone/1.7.0 ${originRef('milestone/1.8.0').slice(0, 7)} feature/42-thing`)
      expect(run.stderr).toContain('The command never rewrites a ticket branch')
      expect(pullRequestBase(stub, 60)).toBe('milestone/1.8.0')
      expect(calls()).toEqual([])
      expect(pushed()).toEqual([])
      expect(originRefs()).toBe(refsBefore)
    })
  })

  describe('AC-2: a ticket squash-merged into milestone/1.8.0, moved to 1.7.0, gets a new draft pull request carrying the cherry-picked commit', () => {
    const realFixtureDir = (): string => git(['rev-parse', '--show-toplevel'])

    /** The squash of ticket 42 on milestone/1.8.0, merged as pull request 50. The ticket is Done and closed. */
    const squashedOnEight = (): string => {
      lines()
      const squash = commitOn('milestone/1.8.0', 'ticket.txt')
      git(['fetch', '-q', 'origin'])
      setFacts({
        ticket: { state: 'closed', status: 'Done', milestone: 'v1.8.0' },
        merged: [{ number: 50, head: 'feature/42-thing', base: 'milestone/1.8.0', mergedAt: new Date().toISOString(), mergeCommit: squash, patchId: patchOf(squash) }]
      })
      setPresence({ develop: 1, 'milestone/1.7.0': 1, 'milestone/1.8.0': 0 })
      return squash
    }

    it('pushes a new branch of milestone/1.7.0 with the work, opens a draft pull request from a detached checkout, sets the milestone and reopens the ticket from a checkout on the new branch', () => {
      const squash = squashedOnEight()
      const seven = originRef('milestone/1.7.0')
      const eight = originRef('milestone/1.8.0')
      const develop = originRef('develop')
      const localBefore = localHeads()

      const run = sf('42', '1.7.0')

      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' })
      // the one thing pushed: a branch that did not exist, created and not forced
      expect(pushed()).toEqual(['create feature/42-thing-1.7.0'])
      const branch = originRef('feature/42-thing-1.7.0')
      expect(git(['rev-parse', `${branch}^`], fixture.repo.originDir)).toBe(seven)
      expect(originFiles('feature/42-thing-1.7.0')).toEqual(expect.arrayContaining(['seven.txt', 'ticket.txt']))
      expect(originFiles('feature/42-thing-1.7.0')).not.toContain('eight.txt')
      expect(git(['log', '-1', '--format=%B', branch], fixture.repo.originDir)).toContain(`(cherry picked from commit ${squash})`)
      // no line was written: milestone/1.8.0 keeps its commit
      expect(originRef('milestone/1.7.0')).toBe(seven)
      expect(originRef('milestone/1.8.0')).toBe(eight)
      expect(originRef('develop')).toBe(develop)
      // the pull request is opened from a detached checkout at the pushed commit, never from the developer's checkout
      const recorded = calls()
      expect(recorded.find((line) => line.startsWith('create-pr '))).toBe('create-pr create-pr 42 --draft --head feature/42-thing-1.7.0 --base milestone/1.7.0')
      const head = recorded.find((line) => line.startsWith('create-pr-head '))
      expect(head).toContain(`create-pr-head ${branch} branch= detached=yes dir=`)
      expect(head).not.toContain(realFixtureDir())
      // the ticket is put in the milestone, then reopened to AI Testing (as the manifest spells the status) from a checkout on the new branch, then the move is recorded
      expect(recorded.filter((line) => !line.startsWith('create-pr'))).toEqual(['milestone assign 42 v1.7.0 line-move=1', 'update-status 42 AI Testing branch=feature/42-thing-1.7.0', 'comment 42'])
      expect(recorded.findIndex((line) => line.startsWith('create-pr '))).toBeLessThan(recorded.findIndex((line) => line.startsWith('milestone')))
      // the developer's clone is where it was, and nothing of the move is left behind
      expect(localHeads()).toBe(localBefore)
      expect(git(['branch', '--show-current'])).toBe('develop')
      expect(git(['status', '--porcelain'])).toBe('')
      expect(
        git(['worktree', 'list', '--porcelain'])
          .split('\n')
          .filter((entry) => entry.startsWith('worktree '))
      ).toHaveLength(1)
      expect(git(['for-each-ref', 'refs/sf-line-sync'])).toBe('')
      expect(scratchLeft()).toEqual([])
      expect(run.stdout).toContain('Line move: #42 to v1.7.0')
      expect(run.stdout).toMatch(/branch\s+done\s+feature\/42-thing-1\.7\.0 created on origin at/)
      expect(run.stdout).toMatch(/pull-request\s+done\s+draft pull request from feature\/42-thing-1\.7\.0 into milestone\/1\.7\.0 opened: https:\/\/github\.com\/example\/lines\/pull\/61/)
      expect(run.stdout).toMatch(/ticket\s+done\s+#42 reopened and moved to AI Testing/)
    })

    it('asks each line about the work with the merged pull requests it read with the facts, so that no line lists them again, and leaves no file behind', () => {
      squashedOnEight()
      const mergedRead = JSON.parse(readFileSync(join(toolDir, 'facts.json'), 'utf8')).mergedPullRequests

      expect(sf('42', '1.7.0').status).toBe(0)

      const asked = readFileSync(join(toolDir, 'presence.log'), 'utf8').split('\n').filter(Boolean)
      // develop, milestone/1.7.0 and milestone/1.8.0, earliest first, up to the line that has the work
      expect(asked.map((entry) => entry.split(' ')[0])).toEqual(['develop', 'milestone/1.7.0', 'milestone/1.8.0'])
      for (const entry of asked) {
        const [, option, ...json] = entry.split(' ')
        expect(option).toBe('--merged-from')
        expect(JSON.parse(json.join(' '))).toEqual(mergedRead)
      }
      expect(scratchLeft()).toEqual([])
    })

    it('says "already" for the branch and the pull request on a second run, and pushes and opens nothing', () => {
      squashedOnEight()
      expect(sf('42', '1.7.0').status).toBe(0)
      const branch = originRef('feature/42-thing-1.7.0')
      setFacts({
        ticket: { state: 'open', status: 'AI Testing', milestone: 'v1.7.0' },
        open: [
          {
            number: 61,
            title: 'feat(#42): add the thing',
            head: 'feature/42-thing-1.7.0',
            base: 'milestone/1.7.0',
            draft: true,
            crossRepository: false,
            url: 'https://github.com/example/lines/pull/61'
          }
        ],
        merged: [JSON.parse(readFileSync(join(toolDir, 'facts.json'), 'utf8')).mergedPullRequests[0]]
      })
      const before = calls().length

      const again = sf('42', '1.7.0')

      expect(again.status).toBe(0)
      expect(pushed()).toEqual([])
      expect(originRef('feature/42-thing-1.7.0')).toBe(branch)
      expect(calls().slice(before)).toEqual(['comment 42'])
      expect(again.stdout).toMatch(/branch\s+already\s+feature\/42-thing-1\.7\.0 is on origin with the work/)
      expect(again.stdout).toMatch(/pull-request\s+already\s+pull request #61 goes from feature\/42-thing-1\.7\.0 into milestone\/1\.7\.0 already/)
      expect(scratchLeft()).toEqual([])
    })

    describe('when the guards of AI Testing refuse the reopening', () => {
      const openAfterFirstRun = (): void => {
        // what the forge answers on the rerun: the draft pull request of the first run is open, the ticket is in the milestone and still closed
        setFacts({
          ticket: { state: 'closed', status: 'Done', milestone: 'v1.7.0' },
          open: [
            {
              number: 61,
              title: 'feat(#42): add the thing',
              head: 'feature/42-thing-1.7.0',
              base: 'milestone/1.7.0',
              draft: true,
              crossRepository: false,
              url: 'https://github.com/example/lines/pull/61'
            }
          ],
          merged: JSON.parse(readFileSync(join(toolDir, 'facts.json'), 'utf8')).mergedPullRequests
        })
      }

      it('still sets the milestone and records the move, prints the command to run by hand, and a rerun finishes the reopening and nothing else', () => {
        squashedOnEight()
        writeFileSync(join(toolDir, 'refuse-update-status'), "✗ Ticket #42 cannot enter 'AI Testing': origin holds several branches of #42 (feature/42-thing, feature/42-thing-1.7.0).\n")

        const first = sf('42', '1.7.0')

        expect(first.status).toBe(1)
        // the work is in place, and so is the milestone: nothing the guards say holds them back
        expect(originHas('feature/42-thing-1.7.0')).toBe(true)
        expect(calls().filter((line) => !line.startsWith('create-pr'))).toEqual(['milestone assign 42 v1.7.0 line-move=1', 'update-status 42 AI Testing branch=feature/42-thing-1.7.0', 'comment 42'])
        expect(first.stdout).toMatch(/milestone\s+done\s+#42 is in v1\.7\.0/)
        expect(first.stdout).toMatch(/ticket\s+failed\s+✗ Ticket #42 cannot enter 'AI Testing'/)
        expect(first.stdout).toContain("workflow-cli.sh update-status 42 'AI Testing'")
        expect(first.stdout).toContain('git worktree add <a new folder> feature/42-thing-1.7.0')
        expect(first.stdout).toContain('sf workflow line move 42 1.7.0')
        expect(readFileSync(join(toolDir, 'comment.md'), 'utf8')).toContain("Still to do: the ticket is not reopened yet (workflow-cli.sh update-status 42 'AI Testing'")
        // the checkout the reopening ran in is gone, and so is the local branch it made
        expect(
          git(['worktree', 'list', '--porcelain'])
            .split('\n')
            .filter((entry) => entry.startsWith('worktree '))
        ).toHaveLength(1)
        expect(git(['branch', '--list', 'feature/42-thing-1.7.0'])).toBe('')

        rmSync(join(toolDir, 'refuse-update-status'))
        openAfterFirstRun()
        const before = calls().length

        const second = sf('42', '1.7.0')

        expect(second.status).toBe(0)
        expect(pushed()).toEqual([])
        expect(calls().slice(before)).toEqual(['update-status 42 AI Testing branch=feature/42-thing-1.7.0', 'comment 42'])
        expect(second.stdout).toMatch(/milestone\s+already\s+#42 is in v1\.7\.0 already/)
        expect(second.stdout).toMatch(/ticket\s+done\s+#42 reopened and moved to AI Testing/)
        expect(readFileSync(join(toolDir, 'comment.md'), 'utf8')).not.toContain('Still to do')
      })

      it('fails the step when the issue is still closed after the status moved, and says which command reopens it', () => {
        squashedOnEight()
        writeFileSync(join(toolDir, 'issue-state.txt'), 'CLOSED')

        const run = sf('42', '1.7.0')

        expect(run.status).toBe(1)
        expect(run.stdout).toMatch(/ticket\s+failed\s+#42 is at AI Testing but its issue is still closed/)
        expect(run.stdout).toContain('gh issue reopen 42')
        expect(calls().filter((line) => line.startsWith('milestone'))).toEqual(['milestone assign 42 v1.7.0 line-move=1'])
      })

      it('fails the step when it cannot be read back whether the issue is open', () => {
        squashedOnEight()
        // the ticket tool answers a state that is neither open nor closed
        writeFileSync(join(toolDir, 'issue-state.txt'), 'UNKNOWN')

        const run = sf('42', '1.7.0')

        expect(run.status).toBe(1)
        expect(run.stdout).toMatch(/ticket\s+failed\s+#42 is at AI Testing, and whether its issue is open could not be read back/)
      })

      it('does not touch a local branch of the new name that is not at the pushed commit: it prints the command to run by hand', () => {
        squashedOnEight()
        // a branch of the developer's own, with that name, somewhere else
        git(['branch', 'feature/42-thing-1.7.0', 'develop'])
        const local = git(['rev-parse', 'feature/42-thing-1.7.0'])

        const run = sf('42', '1.7.0')

        expect(run.status).toBe(1)
        expect(git(['rev-parse', 'feature/42-thing-1.7.0'])).toBe(local)
        expect(run.stdout).toMatch(/ticket\s+failed\s+no checkout of feature\/42-thing-1\.7\.0 to move the ticket from: feature\/42-thing-1\.7\.0 of this clone is at/)
        expect(calls().filter((line) => line.startsWith('update-status'))).toEqual([])
        expect(calls().filter((line) => line.startsWith('milestone'))).toEqual(['milestone assign 42 v1.7.0 line-move=1'])
      })
    })

    it('with --dry-run tries the cherry-pick in a scratch repository, prints the plan and changes nothing', () => {
      squashedOnEight()
      const refsBefore = originRefs()

      const run = sf('42', '1.7.0', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('(dry run)')
      expect(run.stdout).toMatch(/at [0-9a-f]{7} once the cherry-pick applied cleanly in a scratch repository/)
      expect(run.stdout).toContain('reopen #42 and move it to AI Testing')
      expect(originRefs()).toBe(refsBefore)
      expect(pushed()).toEqual([])
      expect(calls()).toEqual([])
      expect(scratchLeft()).toEqual([])
    })

    it('refuses, exit 2, a cherry-pick that conflicts, and has pushed and changed nothing', () => {
      lines()
      // the line the work goes to has its own version of the file the squash adds
      commitOn('milestone/1.7.0', 'ticket.txt', undefined, 'another version\n')
      const squash = commitOn('milestone/1.8.0', 'ticket.txt', undefined, 'the work\n')
      git(['fetch', '-q', 'origin'])
      setFacts({
        ticket: { milestone: 'v1.8.0' },
        merged: [{ number: 50, head: 'feature/42-thing', base: 'milestone/1.8.0', mergedAt: new Date().toISOString(), mergeCommit: squash, patchId: patchOf(squash) }]
      })
      setPresence({ develop: 1, 'milestone/1.7.0': 1, 'milestone/1.8.0': 0 })
      const refsBefore = originRefs()

      const run = sf('42', '1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('The work of #42 does not apply on milestone/1.7.0: ticket.txt conflicts when its commit is cherry-picked. Nothing was pushed or changed.')
      expect(run.stderr).toContain('git cherry-pick -x')
      expect(originRefs()).toBe(refsBefore)
      expect(pushed()).toEqual([])
      expect(calls()).toEqual([])
      expect(originHas('feature/42-thing-1.7.0')).toBe(false)
      expect(scratchLeft()).toEqual([])
    })

    it('refuses a branch of that name that holds other work: it is never moved, no pull request is opened and the ticket does not move', () => {
      squashedOnEight()
      const other = commitOn('feature/42-thing-1.7.0', 'elsewhere.txt', 'milestone/1.7.0')
      git(['fetch', '-q', 'origin'])

      const run = sf('42', '1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('feature/42-thing-1.7.0')
      expect(originRef('feature/42-thing-1.7.0')).toBe(other)
      expect(pushed()).toEqual([])
      expect(calls()).toEqual([])
    })
  })

  describe('AC-3: work already merged into the working branch, moved to a later milestone, is refused with an explanation', () => {
    it('exits 2, says why and what to do, and changes nothing', () => {
      lines()
      const squash = commitOn('develop', 'ticket.txt')
      git(['fetch', '-q', 'origin'])
      setFacts({
        ticket: { state: 'closed', status: 'Done', milestone: 'v1.6.0' },
        merged: [{ number: 50, head: 'feature/42-thing', base: 'develop', mergedAt: '2026-12-10T09:00:00.000Z', mergeCommit: squash, patchId: patchOf(squash) }]
      })
      setPresence({ develop: 0 })
      const refsBefore = originRefs()

      const run = sf('42', '1.8.0')

      expect(run.status).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('#42 cannot move to v1.8.0: its work is on develop, the active milestone v1.6.0, which ships before v1.8.0')
      expect(run.stderr).toContain('#50 (merged 2026-12-10)')
      expect(run.stderr).toContain('Moving it later means reverting it on develop and applying it again on milestone/1.8.0')
      expect(run.stderr).toContain('a revert pull request into develop')
      expect(originRefs()).toBe(refsBefore)
      expect(pushed()).toEqual([])
      expect(calls()).toEqual([])
      expect(gh()).toEqual([])
    })
  })

  // #1575: a project whose tickets are named by a key: the ticket tool is asked by the key, and the pull requests keep their numbers
  describe('in key style', () => {
    const KEY = { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } }

    /** The squash of PROJ-42 on milestone/1.8.0, with a bundled child, once the ticket is closed. */
    const squashedOnEight = (): void => {
      lines()
      const squash = commitOn('milestone/1.8.0', 'ticket.txt')
      git(['fetch', '-q', 'origin'])
      setFacts({
        ticket: { number: 'PROJ-42', state: 'closed', status: 'Done', milestone: 'v1.8.0' },
        merged: [{ number: 50, head: 'feature/PROJ-42-thing', base: 'milestone/1.8.0', mergedAt: new Date().toISOString(), mergeCommit: squash, patchId: patchOf(squash) }],
        children: [{ number: 'PROJ-43', title: 'Child', status: 'In progress', bundled: true, milestone: 'v1.8.0' }]
      })
      setPresence({ develop: 1, 'milestone/1.7.0': 1, 'milestone/1.8.0': 0 })
    }

    it('moves the work, the children and the ticket, and names them by their key everywhere', async () => {
      await writeProjectManifest(KEY)
      squashedOnEight()

      const run = sf('PROJ-42', '1.7.0')

      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' })
      expect(pushed()).toEqual(['create feature/PROJ-42-thing-1.7.0'])
      expect(calls().filter((line) => !line.startsWith('create-pr-head'))).toEqual([
        'create-pr create-pr PROJ-42 --draft --head feature/PROJ-42-thing-1.7.0 --base milestone/1.7.0',
        'milestone assign PROJ-42 v1.7.0 line-move=1',
        'milestone assign PROJ-43 v1.7.0 line-move=1',
        'update-status PROJ-42 AI Testing branch=feature/PROJ-42-thing-1.7.0',
        'comment PROJ-42'
      ])
      expect(run.stdout).toContain('Line move: PROJ-42 to v1.7.0')
      expect(run.stdout).toMatch(/milestone\s+done\s+PROJ-42 is in v1\.7\.0/)
      expect(run.stdout).toMatch(/children\s+done\s+PROJ-43 moved to v1\.7\.0: their commit is on the branch of PROJ-42/)
      expect(run.stdout).toMatch(/ticket\s+done\s+PROJ-42 reopened and moved to AI Testing/)
      expect(run.stdout).toMatch(/comment\s+done\s+a comment records the move on PROJ-42/)
      const comment = readFileSync(join(toolDir, 'comment.md'), 'utf8')
      expect(comment).toContain('- Bundled children moved with it: PROJ-43')
      expect(run.stdout + comment).not.toContain('#PROJ')
    })

    it('gives no gh command for a ticket that is still closed: a key names no GitHub issue', async () => {
      await writeProjectManifest(KEY)
      squashedOnEight()
      writeFileSync(join(toolDir, 'issue-state.txt'), 'CLOSED')

      const run = sf('PROJ-42', '1.7.0')

      expect(run.status).toBe(1)
      expect(run.stdout).toMatch(/ticket\s+failed\s+PROJ-42 is at AI Testing but its issue is still closed/)
      expect(run.stdout).toContain('Reopen PROJ-42 yourself in the ticket tool.')
      expect(run.stdout).not.toContain('gh issue reopen')
    })

    it.each([
      ['a child whose milestone could not be set', 'milestone assign PROJ-43', 'PROJ-43 (the tool refused)'],
      ['a ticket whose comment was not posted', 'comment PROJ-42', 'The comment on PROJ-42 was not posted']
    ])('names by its key %s', async (_, call, message) => {
      await writeProjectManifest(KEY)
      squashedOnEight()
      writeFileSync(join(toolDir, 'fail.txt'), call)
      const run = sf('PROJ-42', '1.7.0')
      expect(run.stdout).toContain(message)
      expect(run.stdout).not.toContain('#PROJ')
    })

    it('names by its key a ticket whose issue could not be read back', async () => {
      await writeProjectManifest(KEY)
      squashedOnEight()
      writeFileSync(join(toolDir, 'issue-state.txt'), 'UNKNOWN')
      expect(sf('PROJ-42', '1.7.0').stdout).toMatch(/ticket\s+failed\s+PROJ-42 is at AI Testing, and whether its issue is open could not be read back/)
    })

    it('says "already" for a ticket that is in the milestone, by its key', async () => {
      await writeProjectManifest(KEY)
      lines()
      setFacts({ ticket: { number: 'PROJ-42', milestone: 'v1.8.0' } })
      const run = sf('PROJ-42', '1.8.0')
      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/milestone\s+already\s+PROJ-42 is in v1\.8\.0 already/)
    })

    it('names the ticket by its key when its facts cannot be read', async () => {
      await writeProjectManifest(KEY)
      lines()
      const run = sf('PROJ-42', '1.8.0')
      // the facts of the fixture are those of ticket 42: an answer about another ticket
      expect(run.status).toBe(1)
      expect(run.stderr).toContain('The facts of PROJ-42 could not be read: the facts are about ticket "42", not PROJ-42')
      expect(calls()).toEqual([])
    })

    it('names the ticket by its key when the tool of the project cannot give its facts at all', async () => {
      await writeProjectManifest(KEY)
      lines()
      writeFileSync(join(toolDir, 'fail.txt'), 'ticket-facts')
      writeFileSync(join(toolDir, 'fail-code.txt'), '2')
      writeFileSync(join(toolDir, 'fail-words.txt'), "The 'jira' adapter does not read tickets and milestones for ticket-facts yet.\n")
      const run = sf('PROJ-42', '1.8.0')
      expect(run.status).toBe(2)
      expect(run.stderr).toContain('The ticket tool of this project cannot give the facts of PROJ-42 (')
      expect(calls()).toEqual([])
    })

    it('cannot tell, exit 1, when the tool of the project cannot be read: the same exit 2, with other words (#1619)', async () => {
      await writeProjectManifest(KEY)
      lines()
      writeFileSync(join(toolDir, 'fail.txt'), 'ticket-facts')
      writeFileSync(join(toolDir, 'fail-code.txt'), '2')
      writeFileSync(join(toolDir, 'fail-words.txt'), "✗ The 'jira' adapter declares contract 99.\n")
      const run = sf('PROJ-42', '1.8.0')
      expect(run.status).toBe(1)
      expect(run.stderr).toContain("The facts of PROJ-42 could not be read: ✗ The 'jira' adapter declares contract 99.")
      expect(run.stderr).toContain('sf status')
      expect(calls()).toEqual([])
    })

    it('names the ticket by its key when its work could not be applied', async () => {
      await writeProjectManifest(KEY)
      squashedOnEight()
      // the line has the same change already, which the tool did not see: the cherry-pick is empty, and git stops without a conflict
      git(['checkout', '-q', 'milestone/1.7.0'])
      git(['checkout', '-q', 'milestone/1.8.0', '--', 'ticket.txt'])
      git(['commit', '-q', '-m', 'the same change'])
      git(['push', '-q', 'origin', 'milestone/1.7.0'])
      git(['checkout', '-q', 'develop'])
      git(['fetch', '-q', 'origin'])
      const run = sf('PROJ-42', '1.7.0')
      expect(run.status).toBe(1)
      expect(run.stderr).toContain('The work of PROJ-42 could not be applied on milestone/1.7.0: ')
      expect([...calls(), ...pushed()]).toEqual([])
    })

    it.each(['42', 'OTHER-42', 'proj-42'])('refuses %s with exit 1, and asks nothing', async (ticket) => {
      await writeProjectManifest(KEY)
      const run = sf(ticket, '1.8.0')
      expect(run.status).toBe(1)
      expect(run.stderr).toContain(`"${ticket}" is not a ticket key such as PROJ-12.`)
      expect([...calls(), ...gh()]).toEqual([])
    })

    it('refuses a style that does not hold with exit 2, before any call, whatever the arguments are', async () => {
      await writeProjectManifest({ ...KEY, tool: 'github-projects' })
      for (const args of [['42', '1.8.0'], ['PROJ-42', '1.8.0'], []]) {
        const run = sf(...args)
        expect(run.status).toBe(2)
        expect(run.stdout).toBe('')
        expect(run.stderr).toContain('workflow.ticketKey.style is "key" and workflow.tool is "github-projects"')
        expect([...calls(), ...gh(), ...pushed()]).toEqual([])
      }
    })
  })

  describe('what it refuses before it reads anything', () => {
    it.each([
      [[], 'Name the ticket and the milestone it moves to'],
      [['42'], 'Name the ticket and the milestone it moves to'],
      [['#42', '1.8.0'], 'is not the number of a ticket'],
      [['42', 'next'], 'is not a version'],
      [['42', '1.8.0', '--force'], 'Unknown option for `sf workflow line move`: --force'],
      [['42', '1.8.0', '--timeout', '0'], 'from 1 to 600']
    ])('exits 1 for %j, and asks nothing', (args, message) => {
      const run = sf(...args)

      expect(run.status).toBe(1)
      expect(run.stderr).toContain(message)
      expect(calls()).toEqual([])
      expect(gh()).toEqual([])
    })

    it('refuses a milestone that is not open, naming the command that makes it, exit 2', () => {
      lines()
      const run = sf('42', '1.9.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('workflow-cli.sh milestone create v1.9.0')
      expect(calls()).toEqual([])
    })

    it('refuses an Epic: it owns no work', () => {
      lines()
      setFacts({ ticket: { issueType: 'sf-epic' } })

      const run = sf('42', '1.8.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('sf workflow line move <child> <milestone>')
      expect(calls()).toEqual([])
    })
  })
})
