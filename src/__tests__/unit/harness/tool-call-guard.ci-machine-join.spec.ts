import { evaluateToolCall, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1420 (FR-CIP-006) — `sf ci machine join` records how a machine the developer lends takes part in the CI (as a GitHub self-hosted runner, or driven by an
// executor), and for a runner it renders the kit that registers the machine. It runs nothing on the machine and never sees a registration token, but the
// choice is the developer's: it decides what runs on the machine and what the pull-request-ready gate reads, so a delegated agent never runs it for real.
// Its dry run renders the kit and writes nothing, so it stays allowed, as the dry runs of the other commands of the group do: it is how an agent finds out what
// the command would do, and what it shows the developer. The session and the developer are not delegated, and decide.

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule
const reasonOf = (input: ToolCall, host: ToolCall['host'] = 'claude-code'): string => evaluateToolCall({ ...input, host })?.reason ?? ''

describe('the guard and sf ci machine join', () => {
  const refused = [
    ['no flag at all', 'sf ci machine join mac-mini'],
    ['as a runner', 'sf ci machine join mac-mini --as runner'],
    ['as a runner, validated', 'sf ci machine join mac-mini --as runner --yes'],
    ['as an executor, validated', 'sf ci machine join mac-mini --as executor --yes'],
    ['as JSON', 'sf ci machine join mac-mini --as runner --json --yes'],
    ['npx', 'npx saasfoundryai ci machine join mac-mini --as runner --yes'],
    ['node', 'node bin/sf.js ci machine join mac-mini --as runner --yes'],
    ['the installed binary', './node_modules/.bin/saasfoundryai ci machine join mac-mini --as runner --yes'],
    ['a flag that only looks like the dry run', 'sf ci machine join mac-mini --as runner --dry-run=no --yes'],
    ['a dry run named as the value of another option', 'sf ci machine join mac-mini --as=--dry-run --yes'],
    ['a dry run that follows a double dash, which is an operand', 'sf ci machine join mac-mini --as runner --yes -- --dry-run'],
    ['a double dash after ci', 'sf ci -- machine join mac-mini --as runner --yes'],
    ['a double dash after machine', 'sf ci machine -- join mac-mini --as runner --yes'],
    ['a double dash at the root', 'sf -- ci machine join mac-mini --as runner --yes']
  ]

  it.each(refused)('refuses %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('ci-machine-join')
  })

  it.each(refused)('allows %s from the primary checkout: the developer and the session decide', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
  })

  it.each([
    ['the dry run, which renders the kit and records nothing', 'sf ci machine join mac-mini --as runner --dry-run'],
    ['the dry run as JSON', 'sf ci machine join mac-mini --as runner --dry-run --json'],
    ['the dry run with the validation flag, which writes nothing', 'sf ci machine join mac-mini --as executor --yes --dry-run'],
    ['the dry run through node', 'node bin/sf.js ci machine join mac-mini --as runner --dry-run'],
    ['its help', 'sf ci machine join --help'],
    ['the help of the group', 'sf ci machine --help'],
    ['the machines as they are recorded', 'sf ci resources list --json'],
    ['text that mentions the command', 'git log --grep="ci machine join"'],
    ['another join', 'git merge --join']
  ])('allows %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBeUndefined()
  })

  it('does not take the join for the analysis, the commitment or the placement, nor the other way round', () => {
    expect(rule(delegated('sf ci machine join mac-mini --as runner --yes'))).toBe('ci-machine-join')
    expect(rule(delegated('sf ci machine analyze mac-mini --yes'))).toBe('ci-machine-analyze')
    expect(rule(delegated('sf ci machine commit mac-mini --yes'))).toBe('ci-machine-commit')
    expect(rule(delegated('sf ci policy set fixed github --yes'))).toBe('ci-policy')
    expect(rule(delegated('sf ci generate'))).toBe('ci-generate')
  })

  it('refuses it of a delegated agent that a Codex host runs, as a Claude Code one', () => {
    expect(rule({ ...delegated('sf ci machine join mac-mini --as runner --yes'), host: 'codex' })).toBe('ci-machine-join')
  })

  it('refuses it inside a chain, a substitution or a wrapper, as the other commands of the group', () => {
    expect(rule(delegated('echo done; sf ci machine join mac-mini --as runner --yes'))).toBe('ci-machine-join')
    expect(rule(delegated('bash -c "sf ci machine join mac-mini --as runner --yes"'))).toBe('ci-machine-join')
    expect(rule(delegated('env CI=1 sf ci machine join mac-mini --as runner --yes'))).toBe('ci-machine-join')
  })

  describe('the reason', () => {
    it('says that the kit is run by the developer on the machine, that no token is an argument, and names --dry-run as the way to read it', () => {
      const reason = reasonOf(delegated('sf ci machine join mac-mini --as runner --yes'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('a delegated agent never joins a machine to the CI')
      expect(reason).toContain('run on that machine by the developer and never by the agent')
      expect(reason).toContain('A registration token is never an argument of it and an agent never sees one')
      expect(reason).toContain('sf ci machine join <label> --as runner --dry-run prints them and records nothing')
      expect(reason).toContain('Stop, show')
    })

    it('says how the developer runs it, on Claude Code and on Codex', () => {
      expect(reasonOf(delegated('sf ci machine join mac-mini --as runner'))).toContain('`! <command>` in Claude Code')
      expect(reasonOf(delegated('sf ci machine join mac-mini --as runner'), 'codex')).toContain('in their own terminal')
    })

    it('never tells the agent a way around the guard, and never repeats what it was given', () => {
      const reason = reasonOf(delegated('sf ci machine join secret-label --as runner --token AAAATOKENCANARY --yes'))
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset|disableAllHooks/)
      expect(reason).not.toContain('AAAATOKENCANARY')
      expect(reason).not.toContain('secret-label')
    })
  })
})
