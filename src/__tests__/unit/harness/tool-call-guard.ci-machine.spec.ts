import { evaluateToolCall, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1420 (FR-CIP-006) — `sf ci machine analyze` logs in to a machine the developer lends, over SSH, to read it, and `sf ci machine commit` records what its owner
// commits of it. Neither is a delegated agent's call: the first needs the developer's own consent to the exact commands (and describes a machine that may serve
// other people), the second records a commitment that is the owner's to give. Their dry runs only print what they would do and connect to nothing: they stay
// allowed, as they do for `sf ci policy set` and `sf ci generate`, because they are how an agent finds out what the command would do and what it shows the
// developer. The session and the developer are not delegated, and decide.

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule
const reasonOf = (input: ToolCall, host: ToolCall['host'] = 'claude-code'): string => evaluateToolCall({ ...input, host })?.reason ?? ''

describe('the guard and sf ci machine analyze', () => {
  const refused = [
    ['no flag at all', 'sf ci machine analyze mac-mini'],
    ['with an alias', 'sf ci machine analyze mac-mini --ssh builder'],
    ['with the consent', 'sf ci machine analyze mac-mini --ssh builder --yes'],
    ['as JSON', 'sf ci machine analyze mac-mini --json'],
    ['npx', 'npx saasfoundryai ci machine analyze mac-mini --yes'],
    ['node', 'node bin/sf.js ci machine analyze mac-mini --yes'],
    ['the installed binary', './node_modules/.bin/saasfoundryai ci machine analyze mac-mini --yes'],
    ['a flag that only looks like the dry run', 'sf ci machine analyze mac-mini --dry-run=no --yes'],
    ['a dry run named as the value of another option', 'sf ci machine analyze mac-mini --json=--dry-run --yes'],
    ['a dry run that follows a double dash, which is an operand', 'sf ci machine analyze mac-mini --yes -- --dry-run'],
    ['a double dash after ci', 'sf ci -- machine analyze mac-mini --yes'],
    ['a double dash after machine', 'sf ci machine -- analyze mac-mini --yes'],
    ['a double dash at the root', 'sf -- ci machine analyze mac-mini --yes']
  ]

  it.each(refused)('refuses %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('ci-machine-analyze')
  })

  it.each(refused)('allows %s from the primary checkout: the developer and the session decide', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
  })

  it.each([
    ['the dry run', 'sf ci machine analyze mac-mini --dry-run'],
    ['the dry run, with the consent flag, which connects to nothing', 'sf ci machine analyze mac-mini --ssh builder --yes --dry-run'],
    ['the dry run as JSON', 'sf ci machine analyze mac-mini --dry-run --json'],
    ['the dry run through node', 'node bin/sf.js ci machine analyze mac-mini --dry-run'],
    ['its help', 'sf ci machine analyze --help'],
    ['the help of the group', 'sf ci machine --help'],
    ['the machines as they are recorded', 'sf ci resources list --json'],
    ['the placement', 'sf ci placement --json'],
    ['the events an executor recorded (#1423)', 'sf ci events --machine mac-mini --since 2026-12-01 --json'],
    ['text that mentions the command', 'git log --grep="ci machine analyze"'],
    ['another analyze', 'sf analyze']
  ])('allows %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBeUndefined()
  })

  describe('the reason', () => {
    it('says the developer consents to the exact commands, and names --dry-run as the way to read them', () => {
      const reason = reasonOf(delegated('sf ci machine analyze mac-mini --yes'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('a delegated agent never connects to a machine the developer lends')
      expect(reason).toContain("developer's own consent")
      expect(reason).toContain('sf ci machine analyze <label> --dry-run prints the commands and connects to nothing')
      expect(reason).toContain('Stop, show')
    })

    it('says how the developer runs it, on Claude Code and on Codex', () => {
      expect(reasonOf(delegated('sf ci machine analyze mac-mini'))).toContain('`! <command>` in Claude Code')
      expect(reasonOf(delegated('sf ci machine analyze mac-mini'), 'codex')).toContain('in their own terminal')
    })

    it('never tells the agent a way around the guard, and never repeats the alias it was given', () => {
      const reason = reasonOf(delegated('sf ci machine analyze mac-mini --ssh secret-alias --yes'))
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset|disableAllHooks/)
      expect(reason).not.toContain('secret-alias')
    })
  })
})

describe('the guard and sf ci machine commit', () => {
  const refused = [
    ['no flag at all', 'sf ci machine commit mac-mini'],
    ['from the analysis', 'sf ci machine commit mac-mini --from-analysis'],
    ['with the validation', 'sf ci machine commit mac-mini --from-analysis --yes'],
    ['with the terms of the host', 'sf ci machine commit mac-mini --max-cores 2 --terms-allow-ci --yes'],
    ['as JSON', 'sf ci machine commit mac-mini --json --yes'],
    ['npx', 'npx saasfoundryai ci machine commit mac-mini --yes'],
    ['node', 'node bin/sf.js ci machine commit mac-mini --yes'],
    ['the installed binary', './node_modules/.bin/saasfoundryai ci machine commit mac-mini --yes'],
    ['a flag that only looks like the dry run', 'sf ci machine commit mac-mini --dry-run=no --yes'],
    ['a dry run that follows a double dash, which is an operand', 'sf ci machine commit mac-mini --yes -- --dry-run'],
    ['a double dash after ci', 'sf ci -- machine commit mac-mini --yes'],
    ['a double dash after machine', 'sf ci machine -- commit mac-mini --yes'],
    ['a double dash at the root', 'sf -- ci machine commit mac-mini --yes']
  ]

  it.each(refused)('refuses %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('ci-machine-commit')
  })

  it.each(refused)('allows %s from the primary checkout: the developer and the session decide', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
  })

  it.each([
    ['the dry run', 'sf ci machine commit mac-mini --from-analysis --dry-run'],
    ['the dry run as JSON', 'sf ci machine commit mac-mini --from-analysis --dry-run --json'],
    ['the dry run with the validation flag, which writes nothing', 'sf ci machine commit mac-mini --max-cores 2 --yes --dry-run'],
    ['the dry run through node', 'node bin/sf.js ci machine commit mac-mini --dry-run'],
    ['its help', 'sf ci machine commit --help'],
    ['text that mentions the command', 'git log --grep="ci machine commit"'],
    ['another commit', 'git commit -m "ci machine"']
  ])('allows %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBeUndefined()
  })

  it('does not take the analysis for the commitment, nor the commitment for the placement', () => {
    expect(rule(delegated('sf ci machine analyze mac-mini --yes'))).toBe('ci-machine-analyze')
    expect(rule(delegated('sf ci machine commit mac-mini --yes'))).toBe('ci-machine-commit')
    expect(rule(delegated('sf ci policy set fixed github --yes'))).toBe('ci-policy')
    expect(rule(delegated('sf ci generate'))).toBe('ci-generate')
  })

  it('refuses both of a delegated agent that a Codex host runs, as a Claude Code one', () => {
    expect(rule({ ...delegated('sf ci machine analyze mac-mini --yes'), host: 'codex' })).toBe('ci-machine-analyze')
    expect(rule({ ...delegated('sf ci machine commit mac-mini --yes'), host: 'codex' })).toBe('ci-machine-commit')
  })

  describe('the reason', () => {
    it('leaves the commitment to the owner of the machine, and names --dry-run as the way to read what it would do', () => {
      const reason = reasonOf(delegated('sf ci machine commit mac-mini --yes'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('a delegated agent never records what is committed of a machine')
      expect(reason).toContain('sf ci machine commit <label> --dry-run prints it and writes nothing')
      expect(reason).toContain('Stop, show')
    })

    it('says how the developer runs it, on Claude Code and on Codex', () => {
      expect(reasonOf(delegated('sf ci machine commit mac-mini'))).toContain('`! <command>` in Claude Code')
      expect(reasonOf(delegated('sf ci machine commit mac-mini'), 'codex')).toContain('in their own terminal')
    })

    it('never tells the agent a way around the guard', () => {
      expect(reasonOf(delegated('sf ci machine commit mac-mini'))).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset|disableAllHooks/)
    })
  })
})
