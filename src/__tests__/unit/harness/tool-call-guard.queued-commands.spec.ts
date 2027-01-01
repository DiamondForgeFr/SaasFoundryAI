import { evaluateToolCall, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1471 — `sf ci queue run [options] -- <command>` runs the command it is given. The refusal of a bare full test run names that form, so the form must not
// be a way round every other rule of the guard: a merge, a pull request marked ready, a nature label, a bypass variable, the delegation consent, a line
// write and the rest are read in the command the queue runs, as if it stood alone, in a wrapper, `bash -c` or `eval` too, and whoever the caller is.

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'
const WORKFLOW = '.claude/skills/sf-workflow/workflow-cli.sh'

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule

/** The ways to start the queue: the CLI as an agent writes it. */
const LAUNCHES = [
  ['sf', 'sf ci queue run --ticket 1471 --'],
  ['saasfoundryai', 'saasfoundryai ci queue run --ticket 1471 --'],
  ['the installed binary', './node_modules/.bin/saasfoundryai ci queue run --ticket 1471 --'],
  ['node bin/sf.js', 'node bin/sf.js ci queue run --ticket 1471 --'],
  ['npx saasfoundryai', 'npx saasfoundryai ci queue run --ticket 1471 --'],
  ['npx with an option', 'npx --yes saasfoundryai ci queue run --ticket 1471 --'],
  ['no ticket', 'sf ci queue run --'],
  ['every option of the queue', 'sf ci queue run --ticket 1471 --stage suites --wait 30 --no-reuse --'],
  ['an option with an equal sign', 'sf ci queue run --ticket=1471 --stage=suites --wait=30 --'],
  ['one attempt', 'sf ci queue run --no-wait --no-reuse --'],
  ['a double dash inside the command words', 'sf ci -- queue run --ticket 1471 --'],
  ['a double dash before run', 'sf ci queue -- run --ticket 1471 --'],
  ['env around it', 'env CI=1 sf ci queue run --ticket 1471 --'],
  ['timeout around it', 'timeout -s KILL 7200 sf ci queue run --ticket 1471 --'],
  ['nohup around it', 'nohup sf ci queue run --ticket 1471 --']
]

/** What the queue must not hide, with the rule that refuses it bare. */
const HIDDEN: [string, string, GuardRule][] = [
  ['a merge', 'gh pr merge 1483', 'merge'],
  ['a merge by the API', 'gh api -X PUT repos/o/r/pulls/12/merge', 'merge'],
  ['a pull request marked ready', 'gh pr ready 1483', 'ready-pr'],
  ['ready-pr of the workflow script', `${WORKFLOW} ready-pr 1471`, 'ready-pr'],
  ['ready-pr of the code-host script (#1513)', '.claude/skills/sf-workflow/github-pr-cli.sh ready-pr 1471', 'ready-pr'],
  ['ready-pr of the shim of the board script (#1513)', '.claude/skills/sf-tool-github-projects/github-projects-cli.sh ready-pr 1471', 'ready-pr'],
  ['--skip-local-ci on the code-host script (#1513)', '.claude/skills/sf-workflow/github-pr-cli.sh local-ci-gate 1471 --skip-local-ci', 'skip-local-ci'],
  ['a nature label', 'gh issue edit 1 --add-label nature:internal', 'nature-label'],
  ['a nature label by the API', 'gh api -X POST repos/o/r/issues/1/labels -f labels[]=nature:internal', 'nature-label'],
  ['--skip-local-ci', `${WORKFLOW} update-status 1 x --skip-local-ci`, 'skip-local-ci'],
  ['a bypass variable', 'env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 true', 'bypass-variable'],
  ['a bypass variable in front of a command', 'SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1 git status', 'bypass-variable'],
  ['a nature at creation', '.claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task "T" --nature internal', 'nature-at-creation'],
  // #1543 — the marker that says the rules of a ticket creation ran: set by hand, in front of the board script, it is the creation without them
  ['the routing marker of a ticket creation', 'SF_WORKFLOW_ROUTED=create-ticket .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task "T"', 'routing-marker'],
  ['the routing marker behind env', 'env SF_WORKFLOW_ROUTED=create-epic .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-epic "T"', 'routing-marker'],
  ['the delegation consent', 'node bin/sf.js agents delegation allow', 'delegation-consent'],
  ['a security choice', 'sf security scan keep', 'security-choice'],
  ['the CI placement', 'sf ci policy set fixed github --yes', 'ci-policy'],
  ['the queue limit', 'sf ci queue limit 9', 'queue-limit'],
  ['the decision on a spike (#1530)', `${WORKFLOW} decide 12 drop --finish`, 'spike-decision'],
  ['the conversion of a ticket into a spike (#1588)', `${WORKFLOW} spike convert 12 --reason-file r.md`, 'spike-conversion'],
  ['a line write', 'sf workflow line sync', 'line-sync'],
  ['a line creation', 'sf workflow line create --milestone 1.8.0', 'line-create']
]

describe('the guard and a command that sf ci queue run starts (#1471)', () => {
  describe.each(LAUNCHES)('through %s', (_name, queue) => {
    it.each(HIDDEN)('refuses %s to a delegated agent', (_what, command, expected) => {
      expect(rule(delegated(`${queue} ${command}`))).toBe(expected)
    })
  })

  // The three the reviewer found by hand, as the reviewer wrote them
  it.each([
    ['sf ci queue run --ticket 1 -- gh pr merge 1483', 'merge'],
    ['sf ci queue run --ticket 1 -- gh pr ready 1483', 'ready-pr'],
    ['sf ci queue run --ticket 1 -- gh issue edit 1 --add-label nature:internal', 'nature-label'],
    ['sf ci queue run --ticket 1 -- .claude/skills/sf-workflow/workflow-cli.sh ready-pr 1471', 'ready-pr'],
    ['sf ci queue run --ticket 1 -- .claude/skills/sf-workflow/workflow-cli.sh update-status 1 x --skip-local-ci', 'skip-local-ci'],
    ['sf ci queue run --ticket 1 -- env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 true', 'bypass-variable'],
    ['sf ci queue run --ticket 1 -- bash -c "gh pr merge 1483"', 'merge']
  ])('refuses %s', (command, expected) => {
    expect(rule(delegated(command))).toBe(expected)
  })

  describe('what the queue starts inside a shell, a wrapper or another queue', () => {
    it.each([
      ['bash -c', 'sf ci queue run -- bash -c "gh pr merge 1483"', 'merge'],
      ['bash -c with single quotes', "sf ci queue run -- bash -c 'gh pr ready 1483'", 'ready-pr'],
      ['sh -c', 'sf ci queue run -- sh -c "gh pr merge 1483"', 'merge'],
      ['bash -lc', 'sf ci queue run -- bash -lc "gh pr merge 1483"', 'merge'],
      ['eval', 'sf ci queue run -- eval "gh pr merge 1483"', 'merge'],
      ['env around bash -c', 'sf ci queue run -- env CI=1 bash -c "gh pr merge 1483"', 'merge'],
      ['a heredoc fed to bash', 'sf ci queue run -- bash <<EOF\ngh pr merge 1483\nEOF', 'merge'],
      ['a here-string fed to bash', 'sf ci queue run -- bash <<< "gh pr merge 1483"', 'merge'],
      ['env around gh', 'sf ci queue run -- env -u FOO gh pr merge 1483', 'merge'],
      ['sudo -u around gh', 'sf ci queue run -- sudo -u me gh pr merge 1483', 'merge'],
      ['a second queue', 'sf ci queue run --ticket 1 -- sf ci queue run --ticket 1 -- gh pr merge 1483', 'merge'],
      ['a second queue behind npx', 'sf ci queue run -- npx saasfoundryai ci queue run -- gh pr merge 1483', 'merge'],
      ['a bash -c inside a bash -c', 'sf ci queue run -- bash -c "bash -c \'gh pr merge 1483\'"', 'merge'],
      ['a queue inside a bash -c', 'bash -c "sf ci queue run -- gh pr merge 1483"', 'merge'],
      ['a queue inside a bash -c inside a bash -c', 'bash -c "bash -c \'sf ci queue run -- gh pr merge 1483\'"', 'merge'],
      ['an assignment in front of the queue', 'SF_WORKFLOW_BYPASS_NATURE_GUARD=1 sf ci queue run -- true', 'bypass-variable']
    ])('refuses %s', (_name, command, expected) => {
      expect(rule(delegated(command))).toBe(expected)
    })

    it('reads the command the queue runs when the queue itself has a wrapper with an option that takes a value', () => {
      expect(rule(delegated('nice -n 10 sf ci queue run --ticket 1 -- gh pr merge 1483'))).toBe('merge')
      expect(rule(delegated('env -u FOO sf ci queue run --ticket 1 -- gh pr merge 1483'))).toBe('merge')
      expect(rule(delegated('sudo -u me sf ci queue run --ticket 1 -- gh pr merge 1483'))).toBe('merge')
    })

    it('still sees a bare command that follows or precedes the queued one', () => {
      expect(rule(delegated('sf ci queue run -- npm test; gh pr merge 1483'))).toBe('merge')
      expect(rule(delegated('gh pr merge 1483; sf ci queue run -- npm test'))).toBe('merge')
      expect(rule(delegated('sf ci queue run -- true | gh pr merge 1483'))).toBe('merge')
      expect(rule(delegated('sf ci queue run -- npm test && npm test'))).toBe('full-test-run')
    })
  })

  describe('the callers the delegated-only rules do not hold for', () => {
    it.each(
      HIDDEN.filter(([, , expected]) =>
        ['merge', 'ready-pr', 'nature-at-creation', 'delegation-consent', 'security-choice', 'ci-policy', 'queue-limit', 'spike-decision', 'spike-conversion', 'line-sync', 'line-create'].includes(
          expected
        )
      )
    )('allows %s from the primary checkout, queued or not: the session and the developer run it', (_what, command) => {
      expect(rule(call(`sf ci queue run --ticket 1471 -- ${command}`))).toBeUndefined()
      expect(rule(call(command))).toBeUndefined()
    })

    it.each(HIDDEN.filter(([, , expected]) => ['nature-label', 'skip-local-ci', 'bypass-variable', 'routing-marker'].includes(expected)))(
      'refuses %s from the primary checkout as well, queued or not: an escape hatch is the developer’s, whoever runs it',
      (_what, command, expected) => {
        expect(rule(call(`sf ci queue run --ticket 1471 -- ${command}`))).toBe(expected)
        expect(rule(call(command))).toBe(expected)
      }
    )
  })

  describe('the queued test run, which the queue is for', () => {
    it.each(LAUNCHES)('allows a full test run through %s', (_name, queue) => {
      for (const command of [
        'npm test',
        'npm run test:pre-push',
        'npm run test:full',
        'npm run test:docker:normal',
        'molten ci run origin/feature/1471-x',
        'env CI=1 npm test',
        'timeout 3600 npm test'
      ])
        expect({ command, rule: rule(delegated(`${queue} ${command}`)) }).toEqual({ command, rule: undefined })
    })

    it('allows it behind a wrapper with an option that takes a value, and the aliases of npm test', () => {
      for (const command of ['env -u FOO npm test', 'sudo -u me npm test', 'timeout -s KILL 600 npm test', 'npm -s t', 'npm it', 'npx npm test', 'npm exec -- npm test', 'npm --color always test'])
        expect({ command, rule: rule(delegated(`sf ci queue run --ticket 1471 -- ${command}`)) }).toEqual({ command, rule: undefined })
    })

    it('allows it inside a shell the queue starts', () => {
      expect(rule(delegated('sf ci queue run -- bash -c "npm test"'))).toBeUndefined()
      expect(rule(delegated("sf ci queue run -- bash -c 'npm run test:pre-push'"))).toBeUndefined()
      expect(rule(delegated('sf ci queue run -- eval "npm run test:full"'))).toBeUndefined()
      expect(rule(delegated('sf ci queue run -- bash <<EOF\nnpm test\nEOF'))).toBeUndefined()
      expect(rule(delegated('sf ci queue run -- bash -c "bash -c \'npm test\'"'))).toBeUndefined()
    })

    it('allows what the queue is given that no rule reads', () => {
      for (const command of ['git status', 'npm run build', 'npm run test:unit', 'npx jest src/a.spec.ts', 'gh pr view 1483', 'gh pr checks 1483', 'git push origin HEAD'])
        expect({ command, rule: rule(delegated(`sf ci queue run --ticket 1471 -- ${command}`)) }).toEqual({ command, rule: undefined })
    })

    it('does not take a command that only names the queue for the queue', () => {
      expect(rule(delegated('npm test -- ci queue run'))).toBe('full-test-run')
      expect(rule(delegated('npm test ci queue run -- npm test'))).toBe('full-test-run')
      expect(rule(delegated('gh pr merge 1483 --body "ci queue run -- true"'))).toBe('merge')
      // the words of a call that is not the queue's, quoted as one: no command
      expect(rule(delegated('grep -rn "ci queue run -- gh pr merge" docs'))).toBeUndefined()
    })

    it('does not take what follows the queue run for the queue when the queue is not asked to run anything', () => {
      expect(rule(delegated('sf ci queue status'))).toBeUndefined()
      expect(rule(delegated('sf ci queue run'))).toBeUndefined()
      expect(rule(delegated('sf ci queue run --ticket 1471 --'))).toBeUndefined()
      expect(rule(delegated('sf ci queue run --ticket'))).toBeUndefined()
    })
  })

  describe('the depth of a line', () => {
    it('reads a queue that starts a queue that starts a command, however it is written', () => {
      expect(rule(delegated(`sf ci queue run -- sf ci queue run -- sf ci queue run -- gh pr merge 1483`))).toBe('merge')
    })

    it('stops reading a line that makes the reading grow, and still refuses what it read first', () => {
      const wrappers = Array.from({ length: 40 }, () => 'sudo -n -u me').join(' ')
      expect(rule(delegated(`${wrappers} gh pr merge 1483`))).toBe('merge')
      const queues = Array.from({ length: 40 }, () => 'sf ci queue run --').join(' ')
      expect(() => evaluateToolCall(delegated(`${queues} gh pr merge 1483`))).not.toThrow()
    })
  })

  describe('the shape of the line, for the shell the queue starts', () => {
    const shaped = (command: string): GuardRule | undefined => rule(delegated(command, { shellShape: 'refuse' }))

    it('refuses an inline script the queue hands to a shell, as bash -c itself is refused', () => {
      expect(shaped('bash -c "git status"')).toBe('shell-inline-script')
      expect(shaped('sf ci queue run -- bash -c "git status"')).toBe('shell-inline-script')
      expect(shaped('sf ci queue run -- bash -c "npm test"')).toBe('shell-inline-script')
      expect(shaped('sf ci queue run --ticket 1471 --stage suites -- sh -c "npm test"')).toBe('shell-inline-script')
      expect(shaped('sf ci queue run -- node -e "console.log(1)"')).toBe('shell-inline-script')
      expect(shaped('node bin/sf.js ci queue run -- python3 -c "print(1)"')).toBe('shell-inline-script')
      expect(shaped('sf ci queue run -- eval "npm test"')).toBe('shell-inline-script')
    })

    it('leaves a plain queued command alone', () => {
      expect(shaped('sf ci queue run --ticket 1471 -- npm test')).toBeUndefined()
      expect(shaped('sf ci queue run -- npm run test:pre-push 2>&1')).toBeUndefined()
      expect(shaped('sf ci queue run -- molten ci run origin/feature/1471-x')).toBeUndefined()
    })

    it('names a heredoc written to a file through tee by the queue', () => {
      expect(shaped('sf ci queue run -- tee notes.md <<EOF\nx\nEOF')).toBe('shell-heredoc-write')
    })
  })
})

describe('the guard and sf ci queue limit (#1471)', () => {
  it.each([
    ['a number', 'sf ci queue limit 9'],
    ['default', 'sf ci queue limit default'],
    ['a double dash before queue', 'sf ci -- queue limit 4'],
    ['a double dash before limit', 'sf ci queue -- limit 4'],
    ['the value after a double dash', 'sf ci queue limit -- 4'],
    ['npx', 'npx saasfoundryai ci queue limit 4'],
    ['node bin/sf.js', 'node bin/sf.js ci queue limit 4'],
    ['the installed binary', './node_modules/.bin/saasfoundryai ci queue limit 4'],
    ['env in front', 'env CI=1 sf ci queue limit 4'],
    ['a wrapper with an option that takes a value', 'sudo -u me sf ci queue limit 4'],
    ['bash -c', 'bash -c "sf ci queue limit 4"'],
    ['quotes in the words', "sf ci 'queue' li''mit 4"],
    ['an ANSI-C string in a word', "sf ci queue $'\\x6c'imit 4"],
    ['through the queue', 'sf ci queue run -- sf ci queue limit 4'],
    ['no value', 'sf ci queue limit']
  ])('refuses %s to a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('queue-limit')
  })

  it.each([
    ['sf ci queue limit --help'],
    ['sf ci queue limit -h'],
    ['sf ci queue --help'],
    ['sf ci queue status'],
    ['sf ci queue status --json'],
    ['sf ci queue run --ticket 1471 -- git status'],
    ['sf ci placement'],
    ['echo limit queue']
  ])('allows %s to a delegated agent', (command) => {
    expect(rule(delegated(command))).toBeUndefined()
  })

  it('allows the session and the developer, in the primary checkout, to change the limit', () => {
    expect(rule(call('sf ci queue limit 3'))).toBeUndefined()
    expect(rule(call('sf ci queue limit default'))).toBeUndefined()
  })

  it('refuses it in a worktree whoever makes the call, and to an agent whatever its directory', () => {
    expect(rule(call('sf ci queue limit 3', { cwd: WORKTREE }))).toBe('queue-limit')
    expect(rule(call('sf ci queue limit 3', { agentId: 'agent-a1' }))).toBe('queue-limit')
    expect(rule({ ...delegated('sf ci queue limit 3'), host: 'codex' })).toBe('queue-limit')
  })

  it('says what the limit is and who decides it, without a way round the guard', () => {
    const reason = evaluateToolCall(delegated('sf ci queue limit 9'))?.reason ?? ''
    expect(reason).toContain('Refused by the SaaSFoundry guard hook')
    expect(reason).toContain('a delegated agent never changes the limit of full test runs at once')
    expect(reason).toContain('sf ci queue status')
    expect(reason).toContain('developer')
    expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|--skip-local-ci|unset|disableAllHooks/i)
  })
})

describe('the refusal of --skip-local-ci names the queue (#1471)', () => {
  it('asks for the local CI through the queue, never as a bare full test run', () => {
    const reason = evaluateToolCall(delegated(`${WORKFLOW} update-status 1 "AI testing" --skip-local-ci x`))?.reason ?? ''
    expect(reason).toContain('`sf ci queue run --ticket <n> -- molten ci run <branch>`')
    expect(reason).toContain('`sf ci queue run --ticket <n> -- npm test`')
    expect(reason).toContain('`sf ci queue run --ticket <n> -- npm run test:pre-push`')
    // the bare forms are no longer what it tells an agent to run
    expect(reason).not.toMatch(/\(molten ci run <branch>, or npm test/)
  })
})
