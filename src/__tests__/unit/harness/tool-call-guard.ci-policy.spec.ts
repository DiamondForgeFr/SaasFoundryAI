import { evaluateToolCall, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1415 (FR-CIP-001) — where the CI runs is the developer's choice (UR-CIP-001): a delegated agent never records a placement with
// `sf ci policy set`. Its dry run only shows the placement, and stays allowed: it is how an agent finds out what the command would do.

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule
const reasonOf = (input: ToolCall, host: ToolCall['host'] = 'claude-code'): string => evaluateToolCall({ ...input, host })?.reason ?? ''

describe('the guard and sf ci policy set', () => {
  const refused = [
    ['a policy on github', 'sf ci policy set fixed github'],
    ['a policy on this computer', 'sf ci policy set fixed local'],
    ['a policy on a machine', 'sf ci policy set fixed mac-mini'],
    ['the validation flag', 'sf ci policy set fixed github --yes'],
    ['the validation flag first', 'sf ci policy set --yes fixed github'],
    ['no flag at all', 'sf ci policy set'],
    ['npx', 'npx saasfoundryai ci policy set fixed github --yes'],
    ['node', 'node bin/sf.js ci policy set fixed github --yes'],
    ['the installed binary', './node_modules/.bin/saasfoundryai ci policy set fixed local --yes'],
    ['a flag that only looks like the dry run', 'sf ci policy set fixed github --yes --dry-run=no'],
    ['a dry run named as the value of another option', 'sf ci policy set fixed github --json=--dry-run'],
    ['a dry run that follows a double dash, which is an operand', 'sf ci policy set fixed github --yes -- --dry-run'],
    ['a double dash after ci', 'sf ci -- policy set fixed github --yes'],
    ['a double dash before the verb', 'sf ci policy -- set fixed github --yes'],
    ['a double dash at the root', 'sf -- ci policy set fixed github --yes'],
    // #1425 — what a kind needs and whether GitHub keeps the secrets decide where the work may go: the developer's too
    ['a need of secrets', 'sf ci policy set-needs release --secrets --yes'],
    ['a need answered no', 'npx saasfoundryai ci policy set-needs release --no-secrets --yes'],
    ['GitHub trusted', 'node bin/sf.js ci policy set-needs --github-trusted --yes']
  ]

  it.each(refused)('refuses %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('ci-policy')
  })

  it.each(refused)('allows %s from the primary checkout: the developer and the session decide', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
  })

  it.each([
    ['the dry run', 'sf ci policy set fixed github --dry-run'],
    ['the dry run, the option first', 'sf ci policy set --dry-run fixed github'],
    ['the dry run as JSON', 'sf ci policy set fixed local --dry-run --json'],
    ['the dry run through npx', 'npx saasfoundryai ci policy set fixed github --dry-run'],
    ['the dry run after a double dash that comes first', 'sf ci -- policy set fixed github --dry-run'],
    ['reading the placement', 'sf ci placement'],
    ['reading the placement as JSON', 'sf ci placement --json'],
    ['listing the resources', 'sf ci resources list --json'],
    ['the queue', 'sf ci queue status'],
    // changing the limit of the queue is refused to a delegated agent since #1471 (the queue-limit rule): reading its help is not
    ['the help of the limit of the queue', 'sf ci queue limit --help'],
    ['text that mentions the command', 'git log --grep="ci policy set"'],
    ['another policy', 'sf security policy set'],
    ['the dry run of a need', 'sf ci policy set-needs release --secrets --dry-run']
  ])('allows %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBeUndefined()
  })

  it('refuses the policy of a delegated agent that a Codex host runs, as a Claude Code one', () => {
    expect(rule({ ...delegated('sf ci policy set fixed github --yes'), host: 'codex' })).toBe('ci-policy')
  })

  describe('the reason', () => {
    it('leaves the choice to the developer, and names --dry-run as the way to read the placement', () => {
      const reason = reasonOf(delegated('sf ci policy set fixed github --yes'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('a delegated agent never records where the CI runs')
      expect(reason).toContain("is the developer's choice")
      expect(reason).toContain('sf ci policy set fixed <resource> --dry-run')
      expect(reason).toContain('Stop, show the change')
      expect(reason).toContain('sf ci policy set-needs')
    })

    it('says how the developer runs it, on Claude Code and on Codex', () => {
      expect(reasonOf(delegated('sf ci policy set fixed github --yes'))).toContain('`! <command>` in Claude Code')
      expect(reasonOf(delegated('sf ci policy set fixed github --yes'), 'codex')).toContain('in their own terminal')
    })

    it('never tells the agent a way around the guard', () => {
      expect(reasonOf(delegated('sf ci policy set fixed github --yes'))).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset|disableAllHooks/)
    })
  })
})
