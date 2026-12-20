import { evaluateToolCall, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1471 — `sf ci queue run -- <command>` (#1330) keeps the full test runs of a clone to its limit, and holds only for the agents that follow the docs. The
// guard makes it binding: a delegated agent never starts `npm test`, `npm run test:pre-push`, `npm run test:full`, `npm run test:docker*` or `molten ci run`
// outside it, and the same command behind `sf ci queue run --` is allowed. The session and the developer, in the primary checkout, run them as they wish.

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule
const reasonOf = (input: ToolCall, host: ToolCall['host'] = 'claude-code'): string => evaluateToolCall({ ...input, host })?.reason ?? ''

describe('the guard and a full test run outside the queue', () => {
  const refused = [
    ['the suites', 'npm test'],
    ['the suites with an option for the runner', 'npm test -- --coverage'],
    ['the suites with a spec file: a bare npm test is not told from a full run', 'npm test -- src/__tests__/unit/a.spec.ts'],
    ['the short form of test', 'npm t'],
    ['the other short form of test', 'npm tst'],
    ['the script named test', 'npm run test'],
    ['run-script', 'npm run-script test'],
    ['the alias rum', 'npm rum test:full'],
    ['the alias urn', 'npm urn test:pre-push'],
    ['the lane of a pull request', 'npm run test:pre-push'],
    ['the whole local validation', 'npm run test:full'],
    ['the Docker lanes', 'npm run test:docker'],
    ['the normal Docker lane', 'npm run test:docker:normal'],
    ['the full Docker lane', 'npm run test:docker:full'],
    ['a Docker scenario', 'npm run test:docker:scenario -- smoke --depth smoke'],
    ['the production images', 'npm run test:docker:images'],
    ['a prefix before the command', 'npm --prefix web test'],
    ['a prefix written with an equal sign', 'npm --prefix=web test'],
    ['a workspace before run', 'npm -w api run test:full'],
    ['a silent run', 'npm --silent test'],
    ['an option between run and the script', 'npm run --silent test:pre-push'],
    ['an assignment in front', 'CI=1 npm test'],
    ['env', 'env CI=1 npm test'],
    ['time', 'time npm test'],
    ['timeout', 'timeout 3600 npm run test:full'],
    ['timeout with a unit', 'timeout 90m npm test'],
    ['timeout with a signal option', 'timeout -k 5 3600 npm test'],
    ['nice', 'nice -n 10 npm run test:pre-push'],
    ['nohup', 'nohup npm run test:pre-push'],
    ['a path to npm', '/usr/local/bin/npm test'],
    ['a pipe', 'npm test 2>&1 | tail -20'],
    ['a redirection', 'npm test > out.log 2>&1'],
    ['the second command of a chain', 'cd web && npm test'],
    ['a command handed to a shell', "bash -c 'npm test'"],
    ['an eval', 'eval "npm run test:full"'],
    ['the Molten pipeline', 'molten ci run origin/feature/1471-guard-full-test-run'],
    ['the Molten pipeline with a flag', 'molten ci run origin/feature/1471-x --force'],
    ['the Molten pipeline with an option first', 'molten --json ci run origin/feature/1471-x'],
    ['the Molten pipeline with a double dash', 'molten ci -- run origin/feature/1471-x'],
    ['the Molten pipeline behind env', 'env MOLTEN_X=1 molten ci run origin/feature/1471-x'],
    // a shell reads these as `npm test`: quotes and backslashes are taken off a word, an ANSI-C string is decoded
    ['an empty pair of quotes in npm', "np''m test"],
    ['npm in double quotes', '"npm" test'],
    ['the command in single quotes', "npm 'test'"],
    ['a quote pair in the command', "npm te''st"],
    ['a backslash in the command', 'npm te\\st'],
    ['a quote pair in the script', "npm run test:pre-pu''sh"],
    ['every word in quotes', "'npm' 'run' 'test:full'"],
    ['an ANSI-C hex escape in npm', "$'\\x6e\\x70\\x6d' test"],
    ['an ANSI-C octal escape in the command', "npm $'\\164'est"],
    ['an ANSI-C escape in the program of Molten', "$'\\x6d'olten ci run origin/feature/1471-x"],
    ['a quote pair in the molten verb', "molten ci ru''n origin/feature/1471-x"]
  ]

  it.each(refused)('refuses %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('full-test-run')
  })

  it.each(refused)('allows %s from the primary checkout: the developer and the session run the suites as they wish', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
  })

  it('refuses it to an agent whatever its directory, and to a call in a worktree whoever makes it', () => {
    expect(rule(call('npm test', { agentId: 'agent-a1' }))).toBe('full-test-run')
    expect(rule(call('npm test', { cwd: WORKTREE }))).toBe('full-test-run')
    expect(rule(call(`cd ${WORKTREE}/web && npm test`))).toBe('full-test-run')
  })

  it('refuses it in a worktree of Codex, which carries no agent id, as it does on Claude Code', () => {
    expect(rule({ ...call('npm run test:pre-push', { cwd: '/work/project/.codex/worktrees/agent-a1' }), host: 'codex' })).toBe('full-test-run')
    expect(rule({ ...delegated('molten ci run origin/x'), host: 'codex' })).toBe('full-test-run')
  })

  it('refuses it before the shape of the line, so that a chain is named by its first reason', () => {
    expect(rule(delegated('npm test 2>&1 | tail -20', { shellShape: 'refuse' }))).toBe('full-test-run')
    expect(rule(delegated('npm test && npm run lint', { shellShape: 'refuse' }))).toBe('full-test-run')
    expect(rule(call('npm test && npm run lint', { shellShape: 'refuse' }))).toBe('shell-chain')
  })

  describe('through the queue', () => {
    it.each([
      ['the suites', 'sf ci queue run -- npm test'],
      ['the suites of a ticket', 'sf ci queue run --ticket 1471 -- npm test'],
      ['the lane of a pull request', 'sf ci queue run --ticket 1471 -- npm run test:pre-push'],
      ['the whole local validation', 'sf ci queue run --ticket 1471 -- npm run test:full'],
      ['the Docker lanes', 'sf ci queue run --ticket 1471 -- npm run test:docker:normal'],
      ['the Molten pipeline', 'sf ci queue run --ticket 1471 --stage local-ci -- molten ci run origin/feature/1471-x'],
      ['a wait', 'sf ci queue run --ticket 1471 --wait 30 -- npm test'],
      ['one attempt', 'sf ci queue run --no-wait -- npm run test:full'],
      ['no reuse', 'sf ci queue run --no-reuse -- npm test'],
      ['the command without a double dash', 'sf ci queue run npm test'],
      ['npx', 'npx saasfoundryai ci queue run --ticket 1471 -- npm test'],
      ['node', 'node bin/sf.js ci queue run --ticket 1471 -- npm run test:pre-push'],
      ['the installed binary', './node_modules/.bin/saasfoundryai ci queue run -- npm test'],
      ['env', 'env CI=1 sf ci queue run -- npm test'],
      ['nohup, in the background', 'nohup sf ci queue run --ticket 1471 -- npm run test:full'],
      ['timeout around the queue', 'timeout 3600 sf ci queue run --ticket 1471 -- npm test'],
      ['a pipe', 'sf ci queue run -- npm test 2>&1 | tail -20'],
      ['quotes in the queue command', "sf ci 'queue' run -- npm test"]
    ])('allows %s to a delegated agent', (_name, command) => {
      expect(rule(delegated(command))).toBeUndefined()
    })

    it('allows the same command on Codex', () => {
      expect(rule({ ...delegated('sf ci queue run --ticket 1471 -- npm test'), host: 'codex' })).toBeUndefined()
    })

    it('still refuses the bare command that follows or precedes a queued one', () => {
      expect(rule(delegated('sf ci queue run -- npm test; npm test'))).toBe('full-test-run')
      expect(rule(delegated('npm test; sf ci queue run -- npm test'))).toBe('full-test-run')
      expect(rule(delegated('sf ci queue status && npm run test:full'))).toBe('full-test-run')
    })

    it('does not take a command that only names the queue for the queue', () => {
      expect(rule(delegated('npm test -- sf ci queue run'))).toBe('full-test-run')
      expect(rule(delegated('env X="sf ci queue run" npm test'))).toBe('full-test-run')
    })
  })

  describe('what is not a full run', () => {
    it.each([
      ['a build', 'npm run build'],
      ['the linter', 'npm run lint'],
      ['the type check', 'npm run type-check'],
      ['the format check', 'npm run format:check'],
      ['an install', 'npm install'],
      ['a clean install', 'npm ci'],
      ['an install of a package that has test in its name', 'npm install jest-test-utils'],
      ['an install of a package named test', 'npm install test'],
      ['the unit suite of a project, which no rule names', 'npm run test:unit -- src/__tests__/unit/a.spec.ts'],
      ['the integration suite', 'npm run test:integration'],
      ['the commit gate', 'npm run test:staged'],
      ['the pre-commit alias', 'npm run test:pre-commit'],
      ['the impact validation', 'npm run test:impact'],
      ['listing the Docker lanes, which runs nothing', 'npm run test:docker:list -- --lane normal'],
      ['a script named after the word test', 'npm run build -- test'],
      ['a script that only starts with test', 'npm run testing'],
      ['a script that is not test:full exactly', 'npm run test:fullish'],
      ['a script name after the double dash, which is an argument of the script', 'npm run build -- test:full'],
      ['npm run alone', 'npm run'],
      ['npm alone', 'npm'],
      ['the help of test', 'npm test --help'],
      ['the short help of test', 'npm test -h'],
      ['the help of npm', 'npm help test'],
      ['the version', 'npm --version'],
      ['npm view', 'npm view test version'],
      ['a jest run on one spec file', 'npx jest src/__tests__/unit/a.spec.ts'],
      ['jest', 'jest --selectProjects unit'],
      ['pnpm, which the rule does not read', 'pnpm test'],
      ['the status of the Molten CI', 'molten ci status'],
      ['the help of the Molten pipeline', 'molten ci run --help'],
      ['another Molten command', 'molten agent send ci-run'],
      ['a Molten word that is one argument', 'molten "ci run"'],
      ['the queue itself', 'sf ci queue status'],
      ['the queue limit', 'sf ci queue limit 2'],
      ['text that mentions the command', 'git log --grep="npm test"'],
      ['a commit message', 'git commit -m "docs: run npm test through the queue"'],
      ['a grep', 'grep -rn "npm test" docs'],
      ['an echo', 'echo npm test'],
      ['a pull request body', 'gh pr create --title t --body "npm test is green"'],
      ['a file named after it', 'cat docs/npm-test.md']
    ])('allows %s to a delegated agent', (_name, command) => {
      expect(rule(delegated(command))).toBeUndefined()
    })
  })

  describe('the reason', () => {
    it('names the queued form of the command the agent typed, and where to see the slots', () => {
      const reason = reasonOf(delegated('npm run test:pre-push'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('a delegated agent never starts a full test run outside the queue')
      expect(reason).toContain('`npm run test:pre-push`')
      expect(reason).toContain('`sf ci queue run --ticket <n> -- npm run test:pre-push`')
      expect(reason).toContain('`sf ci queue status`')
    })

    it('keeps the arguments and the options of the command in the queued form', () => {
      expect(reasonOf(delegated('npm --prefix web test -- --coverage'))).toContain('`sf ci queue run --ticket <n> -- npm --prefix web test -- --coverage`')
      expect(reasonOf(delegated('env CI=1 molten ci run origin/feature/1471-x --force'))).toContain('`sf ci queue run --ticket <n> -- molten ci run origin/feature/1471-x --force`')
    })

    it('says the same on Codex', () => {
      expect(reasonOf(delegated('npm test'), 'codex')).toContain('`sf ci queue run --ticket <n> -- npm test`')
    })

    it('names the queued form and nothing that gets past the guard', () => {
      const reason = reasonOf(delegated('npm test'))
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|--skip-local-ci|unset|disableAllHooks|escape hatch/i)
      expect(reason).not.toContain('! <command>')
    })

    it('is short enough to read in a refusal, whatever the command', () => {
      expect(reasonOf(delegated(`npm run test:docker:scenario -- ${'x'.repeat(400)}`)).length).toBeLessThan(900)
    })
  })
})
