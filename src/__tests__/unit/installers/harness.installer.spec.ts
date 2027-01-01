import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { COMMON_INSTRUCTIONS, GENERATED_INSTRUCTIONS } from '../../../harness/agent-instructions'
import { SESSION_START_COMMAND } from '../../../harness/session-start-hook'
import { HARNESS_ALLOWED_COMMANDS, HARNESS_ASK_COMMANDS, installHarness, installWorkflowArtifacts } from '../../../installers/harness.installer'
import { HarnessAgent, WorkflowConfig } from '../../../types'
import { fileExists } from '../../../utils'

const WORKFLOW: WorkflowConfig = {
  tool: 'github-projects',
  workingBranch: 'develop',
  prTargetBranch: 'develop',
  statuses: [
    { name: 'Backlog', color: 'GRAY' },
    { name: 'Done', color: 'GREEN' }
  ]
}

describe('harness installer', () => {
  let dir: string

  beforeEach(async () => {
    dir = join(tmpdir(), `sf-harness-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await mkdir(dir, { recursive: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  describe('installWorkflowArtifacts', () => {
    it('is a no-op without a workflow or with tool none', async () => {
      await installWorkflowArtifacts({ targetPath: dir })
      await installWorkflowArtifacts({ targetPath: dir, workflow: { tool: 'none' } })

      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-workflow'))).toBe(false)
    })

    it('deposits the workflow skill and the tool skill', async () => {
      await installWorkflowArtifacts({ targetPath: dir, workflow: WORKFLOW })

      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-workflow', 'SKILL.md'))).toBe(true)
      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-tool-github-projects'))).toBe(true)
    })
  })

  describe('installHarness', () => {
    const params = { projectName: 'notulias', version: '9.9.9', mainBranch: 'main' as const, workflow: WORKFLOW }

    it('deposits the full harness on a bare repository', async () => {
      await installHarness({ targetPath: dir, ...params })

      // AGENTS.md from the harness template, placeholders resolved, region filled (#937)
      const agentsMd = await readFile(join(dir, 'AGENTS.md'), 'utf8')
      expect(agentsMd).toContain('# notulias')
      expect(agentsMd).toContain('CLI v9.9.9')
      expect(agentsMd).not.toContain('{{')
      expect(agentsMd).toContain('## Workflow System')
      expect(agentsMd).toContain(GENERATED_INSTRUCTIONS)
      expect(await fileExists(join(dir, 'CLAUDE.md'))).toBe(false)
      expect(await fileExists(join(dir, 'CLAUDE.local.md'))).toBe(false)
      expect(await readFile(join(dir, '.claude', 'rules', 'claude-code.md'), 'utf8')).toContain('SessionStart')

      // Skills + docs + workflow artefacts
      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-workflow', 'SKILL.md'))).toBe(true)
      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-tool-github-projects'))).toBe(true)
      expect(await fileExists(join(dir, '.claude', 'docs'))).toBe(true)
      // #831 — the stack's integration grammar has nothing to govern on a bare repository
      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-integration-rules'))).toBe(false)
      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-git-commit', 'SKILL.md'))).toBe(true)

      // Claude Code hooks
      const settings = JSON.parse(await readFile(join(dir, '.claude', 'settings.json'), 'utf8'))
      expect(settings.hooks.SessionStart[0].hooks[0].command).toBe(SESSION_START_COMMAND)
      expect(settings.hooks.UserPromptSubmit).toBeUndefined()
    })

    it('deposits the stack skills when the manifest says a technical stack is present (#831)', async () => {
      await installHarness({ targetPath: dir, projectName: 'notulias', version: '9.9.9', stackPresent: true })

      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-integration-rules', 'SKILL.md'))).toBe(true)
    })

    it('never overwrites an existing CLAUDE.md — only appends the workflow section', async () => {
      const userContent = '# My project\n\nMy own instructions, hands off.\n'
      await writeFile(join(dir, 'CLAUDE.md'), userContent)

      await installHarness({ targetPath: dir, ...params })

      const claudeMd = await readFile(join(dir, 'CLAUDE.md'), 'utf8')
      expect(claudeMd).toContain('My own instructions, hands off.')
      expect(claudeMd).toContain('## Workflow System')
      expect(claudeMd).not.toContain('{{PROJECT_NAME}}')
      // A CLAUDE.md that predates #937 stays authoritative until the harness v3 → v4 migration (#938)
      expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toBe(COMMON_INSTRUCTIONS)
    })

    it('merges into an existing .claude/settings.json without clobbering it', async () => {
      await mkdir(join(dir, '.claude'), { recursive: true })
      await writeFile(join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(make test)'] } }))

      await installHarness({ targetPath: dir, ...params })

      const settings = JSON.parse(await readFile(join(dir, '.claude', 'settings.json'), 'utf8'))
      // #947 — the user's rule stays first; the harness adds its read-only commands, once
      expect(settings.permissions).toEqual({ allow: ['Bash(make test)', ...HARNESS_ALLOWED_COMMANDS], ask: [...HARNESS_ASK_COMMANDS] })
      expect(settings.hooks.SessionStart).toBeDefined()

      await installHarness({ targetPath: dir, ...params })
      const again = JSON.parse(await readFile(join(dir, '.claude', 'settings.json'), 'utf8'))
      expect(again.permissions.allow).toHaveLength(1 + HARNESS_ALLOWED_COMMANDS.length)
    })

    // #1441 — where work stands by its content: both only read git and the pull requests
    it('allows the two content commands of the workflow CLI, read-only', () => {
      expect(HARNESS_ALLOWED_COMMANDS).toEqual(
        expect.arrayContaining(['Bash(.claude/skills/sf-workflow/workflow-cli.sh work-present *)', 'Bash(.claude/skills/sf-workflow/workflow-cli.sh content-behind *)'])
      )
    })

    // #1434 — the base of a ticket and the lines it is read from: the brief of a delegation runs them before any code
    it('allows base-branch of the workflow CLI and the lines report, read-only', () => {
      expect(HARNESS_ALLOWED_COMMANDS).toEqual(
        expect.arrayContaining(['Bash(.claude/skills/sf-workflow/workflow-cli.sh base-branch *)', 'Bash(sf workflow line list)', 'Bash(sf workflow line list *)'])
      )
      // the commands that create or change a line are not read-only: the only ones allowed are the report and the gate (#1436)
      expect(HARNESS_ALLOWED_COMMANDS.filter((entry) => entry.includes('workflow line')).every((entry) => /line (list|gate)/.test(entry))).toBe(true)
    })

    // #1436 — the milestone gate of a line only reads, and `ready-pr` runs it itself: a person or an agent may run it by hand first
    it('allows the milestone gate of a line, read-only, and nothing else of `line`', () => {
      expect(HARNESS_ALLOWED_COMMANDS).toEqual(expect.arrayContaining(['Bash(sf workflow line gate)', 'Bash(sf workflow line gate *)']))
      expect(HARNESS_ALLOWED_COMMANDS.filter((entry) => entry.includes('workflow line'))).toEqual([
        'Bash(sf workflow line list)',
        'Bash(sf workflow line list *)',
        'Bash(sf workflow line gate)',
        'Bash(sf workflow line gate *)'
      ])
    })

    it('allows only read-only harness commands, never ones that change a ticket, board or PR', () => {
      expect(HARNESS_ALLOWED_COMMANDS).toContain('Bash(.claude/skills/sf-workflow/workflow-cli.sh status *)')
      for (const mutating of ['update-status', 'create-subtask', 'create-ticket', 'create-pr', 'ready-pr', 'draft-pr', 'comment', 'milestone'])
        expect(HARNESS_ALLOWED_COMMANDS.some((rule) => rule.includes(` ${mutating} `) || rule.includes(` ${mutating})`))).toBe(false)
    })

    // The session reads the delegation consent without a prompt (#1026); recording or clearing it is the developer's call.
    it('allows reading the delegation consent, never recording or clearing it', () => {
      expect(HARNESS_ALLOWED_COMMANDS).toEqual(expect.arrayContaining(['Bash(sf agents delegation status)', 'Bash(sf agents delegation status *)']))
      for (const recording of ['allow', 'decline', 'clear']) expect(HARNESS_ALLOWED_COMMANDS.some((rule) => rule.includes(`delegation ${recording}`))).toBe(false)
    })

    // Examine R6: a pattern cannot say "not this flag", so the wide rule stays and the forms that write a route record ask first.
    describe('reading a route is allowed, writing a route record asks', () => {
      /** The matching Claude Code applies to a Bash rule: `*` is any run of characters, the rest is literal. */
      const matches = (rule: string, command: string): boolean => {
        const body = /^Bash\((.*)\)$/.exec(rule)![1]
        return new RegExp(
          `^${body
            .split('*')
            .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
            .join('.*')}$`
        ).test(command)
      }
      /** Claude Code evaluates `ask` before `allow`: a command that matches both asks. */
      const verdict = (command: string): 'allowed' | 'asks' | 'asks (no rule)' => {
        if (HARNESS_ASK_COMMANDS.some((rule) => matches(rule, command))) return 'asks'
        return HARNESS_ALLOWED_COMMANDS.some((rule) => matches(rule, command)) ? 'allowed' : 'asks (no rule)'
      }

      it.each([
        ['sf agents route --task tests --provider claude-code', 'allowed'],
        ['sf agents route --task tests --provider claude-code --json --no-trial', 'allowed'],
        ['sf agents route --task tests --provider claude-code --record', 'asks'],
        ['sf agents route --record --task tests --provider claude-code', 'asks'],
        ['sf agents route --task tests --provider claude-code --ticket 5 --record --json', 'asks'],
        ['sf agents route --task tests --provider claude-code --record --retry-of 0123456789abcdef0123', 'asks'],
        ['sf agents route --retry-of 0123456789abcdef0123 --task tests --provider claude-code --record', 'asks'],
        ['sf agents route --task tests --provider claude-code --retry-of 0123456789abcdef0123', 'asks'],
        ['sf agents routing report', 'allowed'],
        ['sf agents outcome record --provider claude-code --tier build', 'asks (no rule)'],
        ['sf agents outcome mark 5 rework', 'asks (no rule)']
      ])('%s: %s', (command, expected) => {
        expect(verdict(command)).toBe(expected)
      })

      // #1437 — creating a line pushes a branch and writes rulesets: it asks, the dry run included (a pattern cannot say "not --dry-run"),
      // while the two read-only subcommands of `line` stay allowed
      it.each([
        ['sf workflow line create --milestone 1.8.0', 'asks'],
        ['sf workflow line create --stream skylode --label stream:skylode', 'asks'],
        ['sf workflow line create --freeze --ticket 1437', 'asks'],
        ['sf workflow line create --milestone 1.8.0 --dry-run', 'asks'],
        // #1438 — keeping the lines current rewrites branches on origin: it asks on the same terms
        ['sf workflow line sync', 'asks'],
        ['sf workflow line sync --dry-run', 'asks'],
        ['sf workflow line sync --timeout 30', 'asks'],
        // #1439 — moving a ticket to another milestone's line changes a milestone and a pull request and pushes a branch: it asks, the dry run included
        ['sf workflow line move 1439 1.8.0', 'asks'],
        ['sf workflow line move 1439 1.8.0 --dry-run', 'asks'],
        ['npx saasfoundryai workflow line move 1439 1.8.0', 'asks'],
        ['node bin/sf.js workflow line move 1439 1.8.0', 'asks'],
        // #1440 — landing a line pushes it with a lease, opens a pull request, retargets others and deletes a branch: it asks, the dry run included
        ['sf workflow line land 1.7.0', 'asks'],
        ['sf workflow line land --stream skylode', 'asks'],
        ['sf workflow line land 1.7.0 --dry-run', 'asks'],
        ['npx saasfoundryai workflow line land 1.7.0', 'asks'],
        ['node bin/sf.js workflow line land 1.7.0', 'asks'],
        ['saasfoundryai workflow line land milestone/1.7.0', 'asks'],
        // #1438 — the other ways a project runs its CLI ask on the same terms: a pattern names the program as it is written
        ['saasfoundryai workflow line sync', 'asks'],
        ['npx saasfoundryai workflow line sync --dry-run', 'asks'],
        ['node bin/sf.js workflow line sync', 'asks'],
        ['saasfoundryai workflow line create --milestone 1.8.0', 'asks'],
        ['npx saasfoundryai workflow line create --stream skylode', 'asks'],
        ['node bin/sf.js workflow line create --freeze', 'asks'],
        ['saasfoundryai workflow line list', 'asks (no rule)'],
        ['sf workflow line list --json', 'allowed'],
        ['sf workflow line gate freeze 1.6.0', 'allowed']
      ])('%s: %s', (command, expected) => {
        expect(verdict(command)).toBe(expected)
      })

      it('merges the ask rules into the settings once, next to what the project already asks for', async () => {
        await mkdir(join(dir, '.claude'), { recursive: true })
        await writeFile(join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash(git push *)'] } }))
        await installHarness({ targetPath: dir, ...params })
        await installHarness({ targetPath: dir, ...params })
        const settings = JSON.parse(await readFile(join(dir, '.claude', 'settings.json'), 'utf8'))
        expect(settings.permissions.ask).toEqual(['Bash(git push *)', ...HARNESS_ASK_COMMANDS])
      })
    })

    it('installs optional skills when requested', async () => {
      await installHarness({ targetPath: dir, ...params, advancedSkills: ['context7'] })

      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-tool-context7'))).toBe(true)
    })

    it('works without a workflow (skills-only harness)', async () => {
      await installHarness({ targetPath: dir, projectName: 'bare', version: '1.0.0' })

      expect(await fileExists(join(dir, '.claude', 'skills', 'sf-workflow'))).toBe(false)
      expect(await fileExists(join(dir, '.claude', 'docs'))).toBe(true)
      const agentsMd = await readFile(join(dir, 'AGENTS.md'), 'utf8')
      expect(agentsMd).toContain('# bare')
      expect(agentsMd).not.toContain('## Workflow System')
    })

    it('adds shared discovery without removing the Claude workflow', async () => {
      await installHarness({ targetPath: dir, ...params, agents: ['claude-code', 'codex', 'kimi'] })

      const instructions = await readFile(join(dir, 'AGENTS.md'), 'utf8')
      expect(instructions).toContain('Coding-agent identity and onboarding')
      expect(instructions).toContain('## Workflow System')
      expect(await fileExists(join(dir, 'CLAUDE.md'))).toBe(false)
      for (const root of ['.claude', '.agents']) {
        expect(await fileExists(join(dir, root, 'skills', 'sf-workflow', 'SKILL.md'))).toBe(true)
        expect(await fileExists(join(dir, root, 'skills', 'sf-tool-github-projects', 'github-projects-cli.sh'))).toBe(true)
      }
      const sharedCommit = await readFile(join(dir, '.agents', 'skills', 'sf-git-commit', 'SKILL.md'), 'utf8')
      expect(sharedCommit).toMatch(/name: sf-git-commit/)
      expect(sharedCommit).not.toMatch(/^model:/m)
      const settings = JSON.parse(await readFile(join(dir, '.claude', 'settings.json'), 'utf8'))
      expect(settings.hooks.SessionStart).toBeDefined()
    })

    it('writes no undeclared host entrypoint and no shared skill copies by default', async () => {
      await installHarness({ targetPath: dir, ...params })
      expect(await fileExists(join(dir, 'AGENTS.md'))).toBe(true)
      expect(await fileExists(join(dir, 'GEMINI.md'))).toBe(false)
      expect(await fileExists(join(dir, '.agents'))).toBe(false)
    })

    it.each(['codex', 'gemini-cli', 'qwen-code', 'generic'] as const)('does not reinstall customized Claude skills when adding %s', async (agent) => {
      await installHarness({ targetPath: dir, ...params })
      const path = join(dir, '.claude', 'skills', 'sf-git-commit', 'SKILL.md')
      const customized = '# Custom commit procedure\nUse the project workflow.\n'
      await writeFile(path, customized)
      const instructions = await readFile(join(dir, 'AGENTS.md'), 'utf8')
      await installHarness({ targetPath: dir, ...params, agents: [agent] })
      expect(await readFile(path, 'utf8')).toBe(customized)
      expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toBe(instructions)
      expect(await readFile(join(dir, '.agents', 'skills', 'sf-git-commit', 'SKILL.md'), 'utf8')).toContain('Custom commit procedure')
    })

    it('rejects unknown mixed agent selections before depositing the legacy harness', async () => {
      await expect(installHarness({ targetPath: dir, ...params, agents: ['codex', 'unknown-agent' as HarnessAgent] })).rejects.toThrow()
      expect(await fileExists(join(dir, 'AGENTS.md'))).toBe(false)
      expect(await fileExists(join(dir, '.claude'))).toBe(false)
    })

    it('reports a partial existing harness before changing its files', async () => {
      await mkdir(join(dir, '.claude', 'skills', 'personal'), { recursive: true })
      await writeFile(join(dir, '.claude', 'skills', 'personal', 'SKILL.md'), 'personal')
      await expect(installHarness({ targetPath: dir, ...params, agents: ['codex'] })).rejects.toThrow('partial harness')
      expect(await fileExists(join(dir, 'AGENTS.md'))).toBe(false)
      expect(await fileExists(join(dir, '.claude', 'settings.json'))).toBe(false)
      expect(await readFile(join(dir, '.claude', 'skills', 'personal', 'SKILL.md'), 'utf8')).toBe('personal')
    })
  })
})

describe('computeHarnessFileHashes', () => {
  let dir: string

  beforeEach(async () => {
    dir = join(tmpdir(), `sf-harness-hash-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await mkdir(dir, { recursive: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  it('hashes only the deposit dirs, keyed by project-root-relative path', async () => {
    await installHarness({ targetPath: dir, projectName: 'acme', version: '1.0.0', workflow: { tool: 'github-projects', statuses: [{ name: 'Backlog' }, { name: 'Done' }] } })
    await writeFile(join(dir, 'src-user-file.ts'), 'user code')

    const { computeHarnessFileHashes } = await import('../../../installers/harness.installer')
    const hashes = await computeHarnessFileHashes(dir)

    const keys = Object.keys(hashes)
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.every((k) => k.startsWith('.claude/skills/') || k.startsWith('.claude/docs/'))).toBe(true)
    expect(keys).not.toContain('CLAUDE.md')
    expect(keys).not.toContain('.claude/settings.json')
    expect(keys).not.toContain('src-user-file.ts')
    expect(keys.some((k) => k.startsWith('.claude/skills/sf-workflow/'))).toBe(true)
  })

  it('returns an empty map on a repo without deposits', async () => {
    const { computeHarnessFileHashes } = await import('../../../installers/harness.installer')
    expect(await computeHarnessFileHashes(dir)).toEqual({})
  })

  it('does not adopt shared user files into the legacy refresh baseline', async () => {
    await mkdir(join(dir, '.agents', 'skills', 'sf-example'), { recursive: true })
    await mkdir(join(dir, '.agents', 'skills', 'user-example'), { recursive: true })
    await writeFile(join(dir, '.agents', 'skills', 'sf-example', 'SKILL.md'), 'managed')
    await writeFile(join(dir, '.agents', 'skills', 'user-example', 'SKILL.md'), 'user')
    await writeFile(join(dir, 'AGENTS.md'), 'user-owned entry point')
    await writeFile(join(dir, 'GEMINI.md'), 'user-owned Gemini entry point')
    const { computeHarnessFileHashes } = await import('../../../installers/harness.installer')
    expect(Object.keys(await computeHarnessFileHashes(dir))).toEqual([])
  })
})
