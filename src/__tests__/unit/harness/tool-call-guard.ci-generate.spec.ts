import { evaluateToolCall, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1419 (FR-CIP-005) — `sf ci generate` writes the GitHub workflow of the project from its placement, which decides what runs on GitHub-hosted runners and on a
// lent machine: where the CI runs is the developer's choice (UR-CIP-001), so a delegated agent never runs it for real. Its dry run only prints the plan and
// stays allowed: it is how an agent finds out what the command would do, and what it shows the developer. The same terms as `sf ci policy set` (#1415).

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'

const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule
const reasonOf = (input: ToolCall, host: ToolCall['host'] = 'claude-code'): string => evaluateToolCall({ ...input, host })?.reason ?? ''

describe('the guard and sf ci generate', () => {
  const refused = [
    ['no flag at all', 'sf ci generate'],
    ['the JSON report', 'sf ci generate --json'],
    ['the JSON report, a real run', 'sf ci generate --json --yes'],
    ['npx', 'npx saasfoundryai ci generate'],
    ['node', 'node bin/sf.js ci generate'],
    ['the installed binary', './node_modules/.bin/saasfoundryai ci generate'],
    ['a flag that only looks like the dry run', 'sf ci generate --dry-run=no'],
    ['a dry run named as the value of another option', 'sf ci generate --json=--dry-run'],
    ['a dry run that follows a double dash, which is an operand', 'sf ci generate -- --dry-run'],
    ['a double dash after ci', 'sf ci -- generate'],
    ['a double dash at the root', 'sf -- ci generate']
  ]

  it.each(refused)('refuses %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBe('ci-generate')
  })

  it.each(refused)('allows %s from the primary checkout: the developer and the session decide', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
  })

  it.each([
    ['the dry run', 'sf ci generate --dry-run'],
    ['the dry run as JSON', 'sf ci generate --dry-run --json'],
    ['the dry run, the option first', 'sf ci generate --json --dry-run'],
    ['the dry run through npx', 'npx saasfoundryai ci generate --dry-run'],
    ['the dry run through node', 'node bin/sf.js ci generate --dry-run'],
    ['the dry run after a double dash that comes first', 'sf ci -- generate --dry-run'],
    ['its help', 'sf ci generate --help'],
    ['reading the placement', 'sf ci placement --json'],
    ['listing the resources', 'sf ci resources list --json'],
    ['the queue', 'sf ci queue status'],
    ['text that mentions the command', 'git log --grep="ci generate"'],
    ['another generate', 'sf generate types'],
    ['another ci command named generate in another tool', 'npm run generate']
  ])('allows %s from a delegated agent', (_name, command) => {
    expect(rule(delegated(command))).toBeUndefined()
  })

  it('does not take the policy for the definitions, nor the definitions for the policy', () => {
    expect(rule(delegated('sf ci policy set fixed github --yes'))).toBe('ci-policy')
    expect(rule(delegated('sf ci generate'))).toBe('ci-generate')
  })

  it('refuses the definitions of a delegated agent that a Codex host runs, as a Claude Code one', () => {
    expect(rule({ ...delegated('sf ci generate'), host: 'codex' })).toBe('ci-generate')
  })

  describe('the reason', () => {
    it('leaves the choice to the developer, and names --dry-run as the way to read what it would do', () => {
      const reason = reasonOf(delegated('sf ci generate'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('a delegated agent never writes the CI definitions')
      expect(reason).toContain("It is the developer's choice")
      expect(reason).toContain('sf ci generate --dry-run prints the plan and writes nothing')
      expect(reason).toContain('Stop, show what it would do')
    })

    it('says how the developer runs it, on Claude Code and on Codex', () => {
      expect(reasonOf(delegated('sf ci generate'))).toContain('`! <command>` in Claude Code')
      expect(reasonOf(delegated('sf ci generate'), 'codex')).toContain('in their own terminal')
    })

    it('never tells the agent a way around the guard', () => {
      expect(reasonOf(delegated('sf ci generate'))).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset|disableAllHooks/)
    })
  })
})
