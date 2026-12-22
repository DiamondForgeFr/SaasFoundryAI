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
      ['@', 'git push --force origin @'],
      // git takes the next word for the value of --recurse-submodules, so `origin` is still the remote and the push still goes to the checked-out branch
      ['--recurse-submodules no', 'git push --force --recurse-submodules no origin'],
      ['--recurse-submodules on-demand', 'git push -f --recurse-submodules on-demand origin'],
      ['--recurse-submodules abbreviated', 'git push -f --recurse check origin'],
      ['--no-exec, which has no value', 'git push --force --no-exec origin'],
      ['GIT as the program', 'GIT push --force origin'],
      ['git-push called directly', 'git-push --force']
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

  // The lexer ends a command at a backtick, so that what is inside one is read as a command of its own: the push that comes before it is cut, and the words that the
  // backtick expansion prints are the ones git is given. The line is refused whatever the shell shape rule is set to, and the shape rule is not what refuses it.
  describe('a push cut at a backtick expansion', () => {
    const modes = ['off', 'warn', 'refuse'] as const

    it.each([
      ['in the destination', 'git push --force origin HEAD:`printf develop`'],
      ['as the refspec', 'git push --force origin `printf HEAD:develop`'],
      ['to delete', 'git push --delete origin `printf develop`'],
      ['after a +', 'git push origin +`printf HEAD:develop`'],
      ['after an empty source', 'git push origin :`printf develop`'],
      ['for the ticket branch, which the guard cannot tell from a line', `git push --force origin HEAD:\`printf ${OWN_BRANCH}\``],
      ['in a script', 'bash -c "git push --force origin HEAD:\\`printf develop\\`"'],
      ['behind the queue', 'sf ci queue run --ticket 1473 -- git push --force origin `printf HEAD:develop`']
    ])('is refused for the line rewrite rule in every mode of the shell shape rule: %s', (_where, command) => {
      for (const shellShape of modes) expect({ command, shellShape, rule: rule(delegated(command, { shellShape })) }).toEqual({ command, shellShape, rule: 'line-rewrite' })
    })

    it('says that the guard cannot read it, and what cut it', () => {
      const text = reasonOf(delegated('git push --force origin HEAD:`printf develop`', { shellShape: 'off' }))
      expect(text).toContain('a delegated agent never force-pushes or deletes a branch the guard cannot name')
      expect(text).toContain('backtick')
    })

    it.each([
      ['a push that only moves a branch forward', 'git push origin HEAD:`printf feature/1500-x`'],
      ['a push with nothing named', 'git push origin `printf x`'],
      ['a backtick in another command of the line', `echo \`date\`; git push --force origin HEAD:${OWN_BRANCH}`],
      ['a backtick in the command before the pipe', `echo \`date\` | git push --force origin HEAD:${OWN_BRANCH}`],
      ['a backtick that wraps the whole push', `echo \`git push --force origin HEAD:${OWN_BRANCH}\``],
      ['a forced dry run', 'git push --force --dry-run origin HEAD:`printf develop`']
    ])('keeps what stays allowed: %s', (_where, command) => {
      expect({ command, rule: rule(delegated(command, { shellShape: 'off' })) }).toEqual({ command, rule: undefined })
      // in `warn` mode the shape rule only warns, and it is not this rule
      expect(rule(delegated(command, { shellShape: 'warn' }))).not.toBe('line-rewrite')
    })

    it('still lets the shape rule refuse what it refuses: a substitution, with a push that is no rewrite', () => {
      expect(rule(delegated('git push origin HEAD:`printf feature/1500-x`', { shellShape: 'refuse' }))).toBe('shell-substitution')
    })

    it('does not change what the other rules read: a backtick still ends the command before it', () => {
      expect(rule(delegated('echo `sf workflow line sync`', { shellShape: 'off' }))).toBe('line-sync')
      expect(rule(delegated('echo `git push --force origin HEAD:milestone/1.7.0`', { shellShape: 'off' }))).toBe('line-rewrite')
    })
  })

  // `xargs` adds to the push the words it reads from its input: the push the line writes is not the push git runs.
  describe('a push that xargs completes', () => {
    it.each([
      ['a force with its refspec', 'printf HEAD:develop | xargs git push --force origin'],
      ['a replacement string', 'echo HEAD:develop | xargs -I{} git push -f origin {}'],
      ['a force that the input holds', "echo '--force origin develop' | xargs git push"],
      ['a push that forces nothing', 'git branch --list | xargs git push origin'],
      ['a dry run, which the input could cancel', 'git branch --list | xargs git push --dry-run origin'],
      ['another wrapper in front', 'printf x | env FOO=1 xargs git push --force origin'],
      ['sudo in front', 'printf x | sudo xargs git push origin'],
      ['a script', 'bash -c "echo develop | xargs git push --force origin"']
    ])('is refused, whatever the words say: %s', (_form, command) => {
      expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: 'line-rewrite' })
    })

    it('says what xargs does, and asks to name the branch', () => {
      const text = reasonOf(delegated('printf HEAD:develop | xargs git push --force origin'))
      expect(text).toContain('a push completed by `xargs`')
      expect(text).toContain('Name the branch it pushes.')
    })

    it('is a push of the developer or the session, who may pipe a list of branches', () => {
      expect(rule(call('printf HEAD:develop | xargs git push --force origin'))).toBeUndefined()
    })

    it('leaves xargs that runs something else', () => {
      for (const command of ['git branch --list | xargs git branch -d', 'git branch --list | xargs echo git push --force', 'git ls-files | xargs grep -l push']) {
        expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: undefined })
      }
    })
  })

  // The program is written as the file system finds it, and a command can run it from another command: the same words, the same reading.
  describe('the program written another way', () => {
    it.each([
      ['an upper-case name', 'GIT push --force origin HEAD:milestone/1.7.0'],
      ['a name with a capital', 'Git push --force origin HEAD:milestone/1.7.0'],
      ['a path', '/usr/bin/git push --force origin HEAD:milestone/1.7.0'],
      ['a path of a name with a capital', '/usr/bin/Git push --force origin HEAD:milestone/1.7.0'],
      ['a name with an extension', 'git.exe push --force origin HEAD:milestone/1.7.0'],
      ['xcrun', 'xcrun git push --force origin HEAD:milestone/1.7.0'],
      ['xcrun and an SDK', 'xcrun --sdk macosx git push --force origin HEAD:milestone/1.7.0'],
      ['the dashed name', 'git-push --force origin HEAD:milestone/1.7.0'],
      ['the dashed name, with a path', '/usr/lib/git-core/git-push --force origin HEAD:milestone/1.7.0'],
      ['command', 'command git push --force origin HEAD:milestone/1.7.0']
    ])('is read as git push: %s', (_form, command) => {
      expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: 'line-rewrite' })
    })

    it('reads a branch change of the primary checkout the same way, since it is the same reading of the program', () => {
      expect(rule(delegated('GIT switch feature/x', { checkoutOf: () => 'primary' }))).toBe('primary-checkout')
      expect(rule(delegated('git-stash', { checkoutOf: () => 'primary' }))).toBe('primary-checkout')
    })

    it('does not read what is not git', () => {
      for (const command of [
        'gitk push --force origin HEAD:milestone/1.7.0',
        'git-lfs push --force origin HEAD:milestone/1.7.0',
        'digit push --force origin HEAD:milestone/1.7.0',
        'echo GIT push --force origin HEAD:milestone/1.7.0'
      ]) {
        expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: undefined })
      }
    })
  })

  // An alias given on the command line is a verb git expands before it reads the rest: `git -c alias.pf='push --force' pf origin x` is a forced push.
  describe('an alias given on the command line', () => {
    it.each([
      ['a verb', 'git -c alias.p=push p --force origin HEAD:milestone/1.7.0'],
      ['a verb with its options', "git -c alias.pf='push --force' pf origin HEAD:milestone/1.7.0"],
      ['a key in capitals, which git reads in lower case', 'git -c ALIAS.PF=push pf -f origin HEAD:milestone/1.7.0'],
      ['a verb in capitals, which git matches in any case', 'git -c alias.pf=push PF -f origin HEAD:milestone/1.7.0'],
      ['the last alias given', "git -c alias.pf=status -c alias.pf='push -f' pf origin HEAD:milestone/1.7.0"],
      ['an alias from the variables of git', "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.pf GIT_CONFIG_VALUE_0='push -f' git pf origin HEAD:milestone/1.7.0"],
      ['an alias of an alias', "git -c alias.a=b -c alias.b='push -f' a origin HEAD:milestone/1.7.0"],
      ['a shell command', "git -c alias.x='!git push -f origin HEAD:milestone/1.7.0' x"],
      ['a shell command that is an alias that is never run, which is read all the same', "git -c alias.x='!git push -f origin HEAD:milestone/1.7.0' status"]
    ])('is read: %s', (_form, command) => {
      expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: 'line-rewrite' })
    })

    it('leaves an alias of the ticket branch, and an alias of another verb', () => {
      for (const command of [`git -c alias.p=push p --force origin HEAD:${OWN_BRANCH}`, 'git -c alias.st=status st', "git -c alias.pf='push --force' status"]) {
        expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: undefined })
      }
    })
  })

  // Configuration read from the environment: the name is on the line (`--config-env=<name>=<variable>`, `GIT_CONFIG_KEY_<n>=<name>`), and the value may be.
  describe('configuration the line gives git', () => {
    it('reads the refspec of the remote and push.default from the variables of git, as it reads them from -c', () => {
      const own = `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.push GIT_CONFIG_VALUE_0=HEAD:${OWN_BRANCH} git push --force origin`
      const line = 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.push GIT_CONFIG_VALUE_0=HEAD:milestone/1.7.0 git push --force origin'
      const matching = 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=push.default GIT_CONFIG_VALUE_0=matching git push --force origin'
      expect(rule(delegated(own))).toBeUndefined()
      expect(rule(delegated(line))).toBe('line-rewrite')
      expect(rule(delegated(matching))).toBe('line-rewrite')
      expect(rule(delegated(`env ${line}`))).toBe('line-rewrite')
    })

    it('reads GIT_CONFIG_PARAMETERS, which git reads as it reads -c, in both of its forms', () => {
      const own = `GIT_CONFIG_PARAMETERS="'remote.origin.push=HEAD:${OWN_BRANCH}'" git push --force origin`
      const line = `GIT_CONFIG_PARAMETERS="'remote.origin.push=+HEAD:milestone/1.7.0'" git push origin`
      const older = `GIT_CONFIG_PARAMETERS="'remote.origin.push'='+HEAD:milestone/1.7.0'" git push origin`
      const second = `GIT_CONFIG_PARAMETERS="'user.name=x' 'remote.origin.push=HEAD:milestone/1.7.0'" git push --force origin`
      const matching = `GIT_CONFIG_PARAMETERS="'push.default=matching'" git push --force origin`
      const alias = `GIT_CONFIG_PARAMETERS="'alias.pf=push -f'" git pf origin HEAD:milestone/1.7.0`
      expect(rule(delegated(own))).toBeUndefined()
      for (const command of [line, older, second, matching, alias, `env ${line}`]) {
        expect({ command, rule: rule(delegated(command)) }).toEqual({ command, rule: 'line-rewrite' })
      }
    })

    it('reads the second key of two, whatever the order of the keys', () => {
      const command = `GIT_CONFIG_COUNT=2 GIT_CONFIG_VALUE_1=HEAD:milestone/1.7.0 GIT_CONFIG_KEY_1=remote.origin.push GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=x git push --force origin`
      expect(rule(delegated(command))).toBe('line-rewrite')
    })

    it('cannot name the refspec of a remote whose value comes from the environment', () => {
      for (const command of [
        'git --config-env=remote.origin.push=REFSPEC push origin',
        'git --config-env remote.fork.push=REFSPEC push --force fork',
        'git --config-env=Remote.Origin.Push=REFSPEC push'
      ]) {
        const input = delegated(command)
        expect({ command, rule: rule(input) }).toEqual({ command, rule: 'line-rewrite' })
        expect(reasonOf(input)).toContain('environment')
      }
    })

    it('names the refspec of a push, which no configuration replaces', () => {
      expect(rule(delegated(`git --config-env=remote.origin.push=REFSPEC push --force origin HEAD:${OWN_BRANCH}`))).toBeUndefined()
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
