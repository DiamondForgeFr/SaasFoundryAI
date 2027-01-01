import { evaluateToolCall, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1421 (FR-CIP-007) — `sf ci machine remove` takes a machine out of the manifest and moves the kinds of work that ran on it, which changes what the pull-request-ready gate
// reads and what the workflows run on. Where a kind goes when its machine leaves is the developer's choice, so a delegated agent never runs it for real. Its dry run prints
// the removal, names the kinds with nowhere to run and writes nothing, so it stays allowed: it is how an agent shows the developer what would be removed. The session and the
// developer are not delegated, and decide.

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule
const reasonOf = (input: ToolCall, host: ToolCall['host'] = 'claude-code'): string => evaluateToolCall({ ...input, host })?.reason ?? ''

describe('the guard and sf ci machine remove', () => {
  const refused = [
    ['no flag at all', 'sf ci machine remove build-box'],
    ['with the validation', 'sf ci machine remove build-box --yes'],
    ['with a move', 'sf ci machine remove build-box --move nightly=local --yes'],
    ['as JSON', 'sf ci machine remove build-box --json --yes'],
    ['npx', 'npx saasfoundryai ci machine remove build-box --yes'],
    ['node', 'node bin/sf.js ci machine remove build-box --yes'],
    ['the installed binary', './node_modules/.bin/saasfoundryai ci machine remove build-box --yes'],
    ['a flag that only looks like the dry run', 'sf ci machine remove build-box --dry-run=no --yes'],
    ['a dry run named as the value of another option', 'sf ci machine remove build-box --move=--dry-run --yes'],
    ['a dry run that follows a double dash, which is an operand', 'sf ci machine remove build-box --yes -- --dry-run'],
    ['a double dash after ci', 'sf ci -- machine remove build-box --yes'],
    ['a double dash after machine', 'sf ci machine -- remove build-box --yes'],
    ['a double dash at the root', 'sf -- ci machine remove build-box --yes']
  ]

  it.each(refused)('refuses %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('ci-machine-remove')
  })

  it.each(refused)('allows %s from the primary checkout: the developer and the session decide', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
  })

  it.each([
    ['the dry run, which prints the removal and writes nothing', 'sf ci machine remove build-box --dry-run'],
    ['the dry run as JSON', 'sf ci machine remove build-box --dry-run --json'],
    ['the dry run with the validation flag, which still writes nothing', 'sf ci machine remove build-box --yes --dry-run'],
    ['the dry run with a move', 'sf ci machine remove build-box --move nightly=local --dry-run'],
    ['the dry run through node', 'node bin/sf.js ci machine remove build-box --dry-run'],
    ['its help', 'sf ci machine remove --help'],
    ['the help of the group', 'sf ci machine --help'],
    ['text that mentions the command', 'git log --grep="ci machine remove"'],
    ['another remove', 'git remote remove origin']
  ])('allows %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBeUndefined()
  })

  it('does not take the removal for another command of the group, nor the other way round', () => {
    expect(rule(delegated('sf ci machine remove build-box --yes'))).toBe('ci-machine-remove')
    expect(rule(delegated('sf ci machine verify build-box --yes'))).toBe('ci-machine-verify')
    expect(rule(delegated('sf ci machine join build-box --as runner --yes'))).toBe('ci-machine-join')
    expect(rule(delegated('sf ci machine analyze build-box --yes'))).toBe('ci-machine-analyze')
    expect(rule(delegated('sf ci machine commit build-box --yes'))).toBe('ci-machine-commit')
  })

  it('refuses it of a delegated agent that a Codex host runs, as a Claude Code one', () => {
    expect(rule({ ...delegated('sf ci machine remove build-box --yes'), host: 'codex' })).toBe('ci-machine-remove')
  })

  it('refuses it inside a chain, a substitution or a wrapper, as the other commands of the group', () => {
    expect(rule(delegated('echo done; sf ci machine remove build-box --yes'))).toBe('ci-machine-remove')
    expect(rule(delegated('bash -c "sf ci machine remove build-box --yes"'))).toBe('ci-machine-remove')
    expect(rule(delegated('env CI=1 sf ci machine remove build-box --yes'))).toBe('ci-machine-remove')
  })

  describe('the reason', () => {
    it('says that it moves the work that ran on the machine, that the choice is the developer’s, and names --dry-run as the way to read the removal', () => {
      const reason = reasonOf(delegated('sf ci machine remove build-box --yes'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('a delegated agent never removes a machine the developer lends')
      expect(reason).toContain('moves the kinds of work that ran on it')
      expect(reason).toContain("is the developer's choice")
      expect(reason).toContain('sf ci machine remove <label> --dry-run prints it, names the kinds of work that would have nowhere to run, and writes nothing')
      expect(reason).toContain('Stop, show')
    })

    it('says how the developer runs it, on Claude Code and on Codex', () => {
      expect(reasonOf(delegated('sf ci machine remove build-box --yes'))).toContain('`! <command>` in Claude Code')
      expect(reasonOf(delegated('sf ci machine remove build-box --yes'), 'codex')).toContain('in their own terminal')
    })

    it('never tells the agent a way around the guard, and never repeats what it was given', () => {
      const reason = reasonOf(delegated('sf ci machine remove secret-label --move nightly=secret-resource --yes'))
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset|disableAllHooks/)
      expect(reason).not.toContain('secret-label')
      expect(reason).not.toContain('secret-resource')
    })
  })
})
