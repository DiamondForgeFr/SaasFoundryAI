import { lineBranchReaderFor } from '../../../lines/line-branches'
import { evaluateToolCall, type GuardDecision, type ToolCall } from '../../../harness/tool-call-guard'
import { ALLOWED_PUSHES, LINE_MANIFEST, OWN_BRANCH, REFUSED_PUSHES } from '../../helpers/line-rewrite-pushes'

// #1473 — `sf workflow line sync` rewrites the lines under a lease on the commit it read, and refuses a delegated agent. A delegated agent that runs `git push --force`
// at a line does by hand what the command takes care not to do: every other clone, and every pull request into the line, holds what it replaces. The guard refuses the
// push, in every form git has to write it, when it is a delegated agent's and its destination is a line, a branch that is never rewritten, or one the guard cannot name.
// What the workflow asks of an agent stays: it force-pushes its own ticket branch after a rebase, and it pushes anything forward.

const PRIMARY = '/work/project'
const WORKTREE = `${PRIMARY}/.claude/worktrees/agent-a1`

/** The branch checked out in each directory: the worktree of the agent, and everything under it, has the ticket branch of the agent. */
const checkedOut =
  (branches: Record<string, string | undefined> = {}) =>
  (dir: string): string | undefined =>
    dir in branches ? branches[dir] : dir === WORKTREE || dir.startsWith(`${WORKTREE}/`) ? OWN_BRANCH : undefined

const lineBranchOf = lineBranchReaderFor(LINE_MANIFEST)

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({
  host: 'claude-code',
  toolName: 'Bash',
  command,
  cwd: PRIMARY,
  shellShape: 'off',
  workingBranch: 'develop',
  lineBranchOf,
  currentBranchOf: checkedOut(),
  ...extra
})
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const decide = (input: ToolCall): GuardDecision | undefined => evaluateToolCall(input)
const rule = (input: ToolCall): string | undefined => decide(input)?.rule
const reasonOf = (input: ToolCall): string => decide(input)?.reason ?? ''

describe('the line rewrite rule', () => {
  describe('a push that rewrites or deletes a line', () => {
    it.each(REFUSED_PUSHES)('refuses %s from a delegated agent', (_name, command) => {
      expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: 'line-rewrite' })
    })

    it.each(REFUSED_PUSHES)('allows %s from the developer and the session, whose checkout is the primary one', (_name, command) => {
      expect({ command, rule: rule(call(command)) }).toEqual({ command, rule: undefined })
    })

    it('refuses a Codex agent as it refuses a Claude Code one', () => {
      expect(rule({ ...delegated('git push --force origin HEAD:milestone/1.7.0'), host: 'codex' })).toBe('line-rewrite')
    })
  })

  describe('a push that keeps the line, or that is not at it', () => {
    it.each(ALLOWED_PUSHES)('allows %s from a delegated agent', (_name, command) => {
      expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: undefined })
    })
  })

  describe('who is a delegated agent', () => {
    const command = 'git push --force origin HEAD:milestone/1.7.0'

    it('is the call that carries an agent id, wherever it runs', () => {
      expect(rule(call(command, { agentId: 'agent-a1' }))).toBe('line-rewrite')
    })

    it('is the call made in a worktree of an agent, with no agent id', () => {
      expect(rule(call(command, { cwd: WORKTREE }))).toBe('line-rewrite')
      expect(rule(call(command, { cwd: `${PRIMARY}/.codex/worktrees/agent-b2` }))).toBe('line-rewrite')
    })

    it('is the call that moves into a worktree of an agent, with a cd or a -C', () => {
      expect(rule(call(`cd ${WORKTREE} && git push --force origin HEAD:milestone/1.7.0`))).toBe('line-rewrite')
      expect(rule(call(`git -C ${WORKTREE} push --force origin HEAD:milestone/1.7.0`))).toBe('line-rewrite')
    })

    it('is not the developer in the primary checkout, who decides what a line becomes', () => {
      expect(rule(call(command))).toBeUndefined()
    })

    it('does not apply where the guard was given no way to tell a line (a caller that injects none)', () => {
      expect(rule(delegated(command, { lineBranchOf: undefined }))).toBeUndefined()
    })
  })

  describe('the destination of a push that names no branch', () => {
    const lineOf = (branch: string) => checkedOut({ [WORKTREE]: branch })

    it.each([
      ['--force', 'git push --force'],
      ['--force and the remote', 'git push --force origin'],
      ['-f', 'git push -f'],
      ['--force-with-lease', 'git push --force-with-lease origin'],
      ['HEAD', 'git push --force origin HEAD'],
      ['+HEAD', 'git push origin +HEAD'],
      ['@', 'git push --force origin @']
    ])('goes where the checked-out branch goes, so a line checked out is refused: %s', (_name, command) => {
      for (const branch of ['milestone/1.7.0', 'stream/skylode', 'rc-1.7.0', 'develop', 'master']) {
        expect({ command, branch, rule: rule(delegated(command, { currentBranchOf: lineOf(branch) })) }).toEqual({ command, branch, rule: 'line-rewrite' })
      }
    })

    it('names the checked-out branch in the reason', () => {
      expect(reasonOf(delegated('git push --force-with-lease', { currentBranchOf: lineOf('milestone/1.7.0') }))).toContain('`milestone/1.7.0`')
    })

    it('allows the ticket branch of the agent', () => {
      for (const command of ['git push --force', 'git push -f origin HEAD', 'git push --force-with-lease']) expect(rule(delegated(command, { currentBranchOf: lineOf(OWN_BRANCH) }))).toBeUndefined()
    })

    it('reads the branch of the directory the push runs in: a cd and a -C move it', () => {
      const branches = checkedOut({ [`${WORKTREE}/web`]: 'milestone/1.7.0', '/work/other': 'milestone/1.7.0' })
      expect(rule(delegated('cd web && git push --force', { currentBranchOf: branches }))).toBe('line-rewrite')
      expect(rule(delegated('git -C web push --force', { currentBranchOf: branches }))).toBe('line-rewrite')
      expect(rule(delegated('git -C /work/other push --force origin', { currentBranchOf: branches }))).toBe('line-rewrite')
      expect(rule(delegated('git push --force', { currentBranchOf: branches }))).toBeUndefined()
      expect(rule(delegated('git -C . push --force', { currentBranchOf: branches }))).toBeUndefined()
    })

    describe('which cannot be read', () => {
      it.each([
        ['a detached HEAD, or a rebase in the middle', 'git push --force origin', { currentBranchOf: () => undefined }],
        ['a guard that was given no way to read it', 'git push --force-with-lease', { currentBranchOf: undefined }],
        ['a repository elsewhere, by a variable', 'GIT_DIR=/elsewhere/.git git push --force origin', {}],
        ['a repository elsewhere, by an option', 'git --git-dir /elsewhere/.git push --force origin', {}],
        ['a work tree elsewhere', 'git --work-tree=/elsewhere push --force origin', {}],
        ['a common directory elsewhere', 'env GIT_COMMON_DIR=/elsewhere git push --force origin', {}],
        ['a directory that cannot be known without a shell', 'git -C ~/project push --force origin', {}],
        ['a cd that cannot be known without a shell', 'cd "$PROJECT" && git push --force origin', {}]
      ] as Array<[string, string, Partial<ToolCall>]>)('is refused, because it could be a line: %s', (_name, command, extra) => {
        const input = delegated(command, extra)
        expect({ command, rule: rule(input) }).toEqual({ command, rule: 'line-rewrite' })
        expect(reasonOf(input)).toContain('a delegated agent never force-pushes or deletes a branch the guard cannot name')
      })

      it('is not refused when the push names its branch, which is always possible', () => {
        for (const command of [`git push --force origin HEAD:${OWN_BRANCH}`, `git --git-dir=/elsewhere/.git push --force origin HEAD:${OWN_BRANCH}`, `git -C ~/project push -f origin ${OWN_BRANCH}`]) {
          expect({ command, rule: rule(delegated(command, { currentBranchOf: () => undefined })) }).toEqual({ command, rule: undefined })
        }
      })

      it('is not refused when the push does not force or delete, whatever is checked out', () => {
        for (const command of ['git push', 'git push origin HEAD', 'git -c push.default=matching push origin', 'GIT_DIR=/elsewhere/.git git push origin HEAD']) {
          expect({ command, rule: rule(delegated(command, { currentBranchOf: () => undefined })) }).toEqual({ command, rule: undefined })
        }
      })
    })

    it('asks the configuration given on the command line, which a refspec of the remote replaces', () => {
      expect(rule(delegated('git -c remote.origin.push=HEAD:milestone/1.7.0 push --force origin'))).toBe('line-rewrite')
      expect(rule(delegated(`git -c remote.origin.push=HEAD:${OWN_BRANCH} push --force origin`))).toBeUndefined()
    })
  })

  describe('the first push of a line that is refused, in a command that holds several', () => {
    it('refuses the line even when an own-branch push comes first', () => {
      expect(rule(delegated(`git push --force origin HEAD:${OWN_BRANCH} && git push --force origin HEAD:milestone/1.7.0`))).toBe('line-rewrite')
    })

    it('allows both when neither is a line', () => {
      expect(rule(delegated(`git push --force origin HEAD:${OWN_BRANCH} && git push --force origin HEAD:feature/1500-other`))).toBeUndefined()
    })
  })

  describe('the lines it knows', () => {
    const forced = (branch: string): string => rule(delegated(`git push --force origin HEAD:${branch}`)) ?? 'allowed'

    it('refuses the milestone, stream and release lines, the working and release branches and the trunk names', () => {
      for (const branch of ['milestone/1.7.0', 'milestone/2.0.0-rc.1', 'stream/skylode', 'stream/anything', 'rc-1.7.0', 'rc-1.7', 'develop', 'master', 'main', 'trunk']) {
        expect({ branch, rule: forced(branch) }).toEqual({ branch, rule: 'line-rewrite' })
      }
    })

    it('allows a ticket branch and the branches of a person, whatever they hold in their name', () => {
      for (const branch of [
        'feature/1473-x',
        'fix/1473-y',
        'feature/milestone-1.7.0',
        'fix/stream-skylode',
        'hotfix/rc-1.7.0',
        'dependabot/npm_and_yarn/x',
        'milestone',
        'stream',
        'milestones/1.7.0',
        'develop-2',
        'my/develop'
      ]) {
        expect({ branch, rule: forced(branch) }).toEqual({ branch, rule: 'allowed' })
      }
    })

    it('reads the names of the project: the working, PR-target and release branches, and the patterns of the lines', () => {
      const reader = lineBranchReaderFor({
        workflow: {
          workingBranch: 'trunk-dev',
          prTargetBranch: 'integration',
          releaseBranch: 'production',
          branchNaming: { milestone: 'train/{version}', stream: 'team-{name}', release: 'ship-{version}' }
        }
      })
      const own = (branch: string): string => rule(delegated(`git push --force origin HEAD:${branch}`, { lineBranchOf: reader })) ?? 'allowed'
      // the defaults stay besides the patterns the project chose: a manifest edited in the worktree of the agent lifts nothing
      for (const branch of ['trunk-dev', 'integration', 'production', 'train/1.7.0', 'team-skylode', 'ship-1.7.0', 'rc-1.7.0', 'milestone/1.7.0', 'stream/skylode']) {
        expect({ branch, rule: own(branch) }).toEqual({ branch, rule: 'line-rewrite' })
      }
      for (const branch of ['feature/1473-x', 'train', 'team-']) expect({ branch, rule: own(branch) }).toEqual({ branch, rule: 'allowed' })
    })

    it('knows the lines of a project whose manifest names none', () => {
      const reader = lineBranchReaderFor(undefined)
      for (const branch of ['milestone/1.7.0', 'stream/x', 'rc-1.7.0', 'develop', 'master', 'main']) {
        expect({ branch, rule: rule(delegated(`git push --force origin HEAD:${branch}`, { lineBranchOf: reader })) }).toEqual({ branch, rule: 'line-rewrite' })
      }
    })
  })

  describe('no flag, variable or form lifts it', () => {
    it.each([
      ['a bypass variable', 'SF_WORKFLOW_BYPASS_REASON=hotfix git push --force origin HEAD:milestone/1.7.0'],
      ['an env variable of the CLI', 'env SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1 git push --force origin HEAD:milestone/1.7.0'],
      ['--no-verify', 'git push --no-verify --force origin HEAD:milestone/1.7.0'],
      ['--dry-run named as a value', 'git push --force -o --dry-run origin HEAD:milestone/1.7.0'],
      ['an option that only looks like the dry run', 'git push --force --dry-run=false origin HEAD:milestone/1.7.0']
    ])('%s', (_name, command) => {
      expect(rule(delegated(command))).toBeDefined()
    })
  })

  describe('the reason', () => {
    const reason = (command: string, extra: Partial<ToolCall> = {}): string => reasonOf(delegated(command, extra))

    it('says who is refused, what the push would do and to which branch, and what the branch is', () => {
      const text = reason('git push --force origin HEAD:milestone/1.7.0')
      expect(text).toContain('Refused by the SaaSFoundry guard hook')
      expect(text).toContain('a delegated agent never rewrites a line on origin')
      expect(text).toContain('a forced push (`--force`) would rewrite `milestone/1.7.0`, a milestone line')
    })

    it('names the command of the line family that does what the push did, for the developer to run in the coordinating session', () => {
      const rewrite = reason('git push --force-with-lease origin HEAD:stream/skylode')
      expect(rewrite).toContain('a stream line')
      expect(rewrite).toContain('Ask the developer for `sf workflow line sync`')
      expect(rewrite).toContain('the coordinating session')
      expect(rewrite).toContain('`sf workflow line move`')
      expect(rewrite).toContain('`sf workflow line land`')
      expect(rewrite).toContain('--dry-run')
      const deletion = reason('git push origin --delete milestone/1.7.0')
      expect(deletion).toContain('a deletion (`--delete`) would delete `milestone/1.7.0`')
      expect(deletion).toContain('Ask the developer for `sf workflow line land`')
    })

    it('says that no command rewrites the working branch, the release branch and a release line, and does not offer one', () => {
      for (const [command, what] of [
        ['git push -f origin HEAD:develop', 'the working branch'],
        ['git push -f origin HEAD:master', 'the release branch'],
        ['git push -f origin HEAD:rc-1.7.0', 'a release line'],
        ['git push -f origin HEAD:main', 'a trunk branch']
      ]) {
        const text = reason(command)
        expect(text).toContain(what)
        expect(text).toContain('No command of the harness rewrites or deletes it')
        expect(text).not.toContain('Ask the developer for `sf workflow line')
      }
    })

    it('leaves the force of the own ticket branch in the reason, as the way to do what the agent may', () => {
      expect(reason('git push --force origin HEAD:milestone/1.7.0')).toContain('git push --force-with-lease origin HEAD:<ticket branch>')
    })

    it('ends on stopping and asking, with the path of the host', () => {
      const text = reason('git push --force origin HEAD:milestone/1.7.0')
      expect(text).toContain('Stop, report which line you meant to change and why, and ask the developer.')
      expect(reasonOf({ ...delegated('git push --force origin HEAD:milestone/1.7.0'), host: 'codex' })).toContain('Stop, report which line you meant to change and why, and ask the developer.')
    })

    it('does not name a way around the guard', () => {
      for (const command of ['git push --force origin HEAD:milestone/1.7.0', 'git push --mirror origin', 'git push --force origin refs/heads/*:refs/heads/*']) {
        const text = reason(command)
        expect(text).not.toMatch(/SF_WORKFLOW_BYPASS|bypass|--no-verify|git -c|GIT_DIR/i)
      }
    })

    it('says that the branches of origin as a whole are not a push of an agent', () => {
      const text = reason('git push --mirror origin')
      expect(text).toContain('a delegated agent never rewrites the branches of origin as a whole')
      expect(text).toContain('`--mirror`')
    })

    it('says what the guard could not tell, and asks to name the branch', () => {
      const text = reason('git push --force origin "refs/heads/*:refs/heads/*"')
      expect(text).toContain('a delegated agent never force-pushes or deletes a branch the guard cannot name')
      expect(text).toContain('is a pattern')
      expect(text).toContain('Name the branch it pushes.')
      expect(reason('git push --force', { currentBranchOf: () => undefined })).toContain('detached HEAD')
    })
  })

  describe('with the other rules', () => {
    it('leaves the other git commands of a delegated agent alone', () => {
      for (const command of [
        'git status',
        'git fetch origin',
        `git rebase origin/develop`,
        'git commit -m "x"',
        'git reset --hard origin/develop',
        'git branch -D feature/1473-x',
        'git push origin --delete'
      ]) {
        expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: undefined })
      }
    })

    it('comes before the shell shape rule, so that a chain that rewrites a line is told for what it does', () => {
      const input = delegated('git fetch origin && git push --force origin HEAD:milestone/1.7.0', { shellShape: 'refuse' })
      expect(rule(input)).toBe('line-rewrite')
    })

    it('leaves a chain with no line in it to the shell shape rule', () => {
      expect(rule(delegated(`git fetch origin && git push --force origin HEAD:${OWN_BRANCH}`, { shellShape: 'refuse' }))).toBe('shell-chain')
    })

    it('does not take the primary checkout rule for the push, nor the push for the primary checkout', () => {
      expect(rule(delegated('git push --force origin HEAD:milestone/1.7.0', { checkoutOf: () => 'primary' }))).toBe('line-rewrite')
      expect(rule(delegated('git switch feature/x', { checkoutOf: () => 'primary' }))).toBe('primary-checkout')
    })
  })
})
