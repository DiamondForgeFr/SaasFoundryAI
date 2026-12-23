import { evaluateToolCall, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1423 (FR-CIP-008) — `sf ci machine verify` logs in to a machine the developer lends, over SSH, to read the service of its runner (what systemd holds, what the kernel
// applies) and say whether the limits of the commitment are in effect. It changes nothing there, but the login needs the developer's own consent to the exact commands, and
// what it reads describes a machine that may serve other people, so a delegated agent never runs it for real. Its dry run prints the commands and connects to nothing, so it
// stays allowed, as for the analysis. The session and the developer are not delegated, and decide.

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule
const reasonOf = (input: ToolCall, host: ToolCall['host'] = 'claude-code'): string => evaluateToolCall({ ...input, host })?.reason ?? ''

describe('the guard and sf ci machine verify', () => {
  const refused = [
    ['no flag at all', 'sf ci machine verify build-box'],
    ['with the consent', 'sf ci machine verify build-box --yes'],
    ['with an alias', 'sf ci machine verify build-box --ssh builder --yes'],
    ['as JSON', 'sf ci machine verify build-box --json --yes'],
    ['npx', 'npx saasfoundryai ci machine verify build-box --yes'],
    ['node', 'node bin/sf.js ci machine verify build-box --yes'],
    ['the installed binary', './node_modules/.bin/saasfoundryai ci machine verify build-box --yes'],
    ['a flag that only looks like the dry run', 'sf ci machine verify build-box --dry-run=no --yes'],
    ['a dry run named as the value of another option', 'sf ci machine verify build-box --ssh=--dry-run --yes'],
    ['a dry run that follows a double dash, which is an operand', 'sf ci machine verify build-box --yes -- --dry-run'],
    ['a double dash after ci', 'sf ci -- machine verify build-box --yes'],
    ['a double dash after machine', 'sf ci machine -- verify build-box --yes'],
    ['a double dash at the root', 'sf -- ci machine verify build-box --yes']
  ]

  it.each(refused)('refuses %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('ci-machine-verify')
  })

  it.each(refused)('allows %s from the primary checkout: the developer and the session decide', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
  })

  it.each([
    ['the dry run, which prints the commands and connects to nothing', 'sf ci machine verify build-box --dry-run'],
    ['the dry run as JSON', 'sf ci machine verify build-box --dry-run --json'],
    ['the dry run with the consent flag, which still connects to nothing', 'sf ci machine verify build-box --yes --dry-run'],
    ['the dry run through node', 'node bin/sf.js ci machine verify build-box --dry-run'],
    ['its help', 'sf ci machine verify --help'],
    ['the help of the group', 'sf ci machine --help'],
    ['text that mentions the command', 'git log --grep="ci machine verify"'],
    ['another verify', 'git verify-commit HEAD']
  ])('allows %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBeUndefined()
  })

  it('does not take the verification for another command of the group, nor the other way round', () => {
    expect(rule(delegated('sf ci machine verify build-box --yes'))).toBe('ci-machine-verify')
    expect(rule(delegated('sf ci machine join build-box --as runner --yes'))).toBe('ci-machine-join')
    expect(rule(delegated('sf ci machine analyze build-box --yes'))).toBe('ci-machine-analyze')
    expect(rule(delegated('sf ci machine commit build-box --yes'))).toBe('ci-machine-commit')
  })

  it('refuses it of a delegated agent that a Codex host runs, as a Claude Code one', () => {
    expect(rule({ ...delegated('sf ci machine verify build-box --yes'), host: 'codex' })).toBe('ci-machine-verify')
  })

  it('refuses it inside a chain, a substitution or a wrapper, as the other commands of the group', () => {
    expect(rule(delegated('echo done; sf ci machine verify build-box --yes'))).toBe('ci-machine-verify')
    expect(rule(delegated('bash -c "sf ci machine verify build-box --yes"'))).toBe('ci-machine-verify')
    expect(rule(delegated('env CI=1 sf ci machine verify build-box --yes'))).toBe('ci-machine-verify')
  })

  describe('the reason', () => {
    it('says that it logs in over SSH and needs the developer consent, and names --dry-run as the way to read the commands', () => {
      const reason = reasonOf(delegated('sf ci machine verify build-box --yes'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('a delegated agent never connects to a machine the developer lends')
      expect(reason).toContain('sf ci machine verify logs in over SSH to read the service of its runner')
      expect(reason).toContain("needs the developer's own consent to the exact commands it runs")
      expect(reason).toContain('sf ci machine verify <label> --dry-run prints the commands and connects to nothing')
      expect(reason).toContain('Stop, show')
    })

    it('says how the developer runs it, on Claude Code and on Codex', () => {
      expect(reasonOf(delegated('sf ci machine verify build-box --yes'))).toContain('`! <command>` in Claude Code')
      expect(reasonOf(delegated('sf ci machine verify build-box --yes'), 'codex')).toContain('in their own terminal')
    })

    it('never tells the agent a way around the guard, and never repeats what it was given', () => {
      const reason = reasonOf(delegated('sf ci machine verify secret-label --ssh secret-alias --yes'))
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset|disableAllHooks/)
      expect(reason).not.toContain('secret-label')
      expect(reason).not.toContain('secret-alias')
    })
  })
})
