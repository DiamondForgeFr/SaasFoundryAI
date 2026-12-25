import { mkdir, readFile, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import inquirer from 'inquirer'

const HOME_DIR = join(tmpdir(), `sf-wf-use-home-${process.pid}`)

jest.mock('inquirer')
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: () => HOME_DIR
}))
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execSync: jest.fn(() => {
    throw new Error('gh unavailable in tests')
  }),
  // What the command starts gh with (#1556): a machine where gh is not installed
  execFileSync: jest.fn(() => {
    throw Object.assign(new Error('gh unavailable in tests'), { code: 'ENOENT' })
  })
}))

import { workflowAfterUse, workflowCommand, workflowConfigIssues } from '../../../commands/workflow'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock

const SOLO_MANIFEST = {
  version: '1.0.0',
  structure: 'cli',
  projectName: 'acme',
  mainBranch: 'main',
  workflow: {
    tool: 'github-projects',
    template: 'SaaSFoundry Solo',
    projectUrl: 'https://github.com/orgs/FakeOrg/projects/9',
    workingBranch: 'main',
    prTargetBranch: 'main',
    statuses: [
      { name: 'Backlog', color: 'GRAY' },
      { name: 'In Progress', color: 'BLUE' },
      { name: 'AI Testing', color: 'PURPLE' },
      { name: 'In Review', color: 'PINK' },
      { name: 'Done', color: 'GREEN' }
    ],
    issueTypes: [{ name: 'sf-epic' }, { name: 'sf-story' }, { name: 'sf-task' }, { name: 'sf-issue' }]
  }
}

// TC-6 (FR-CONFIG-ENGINE-05 / DS-3): upgrading a solo project to the team
// preset is an in-place operation — manifest extended, skill docs regenerated,
// no duplicate CLAUDE.md section, issue types/labels untouched.
describe('sf workflow use <built-in preset> (in-place upgrade)', () => {
  let projectDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-wf-use-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(projectDir, { recursive: true })
    await mkdir(HOME_DIR, { recursive: true })
    process.chdir(projectDir)

    jest.clearAllMocks()
    mockedPrompt.mockResolvedValue({ projectUrl: SOLO_MANIFEST.workflow.projectUrl })
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await writeFile('.saasfoundry.json', JSON.stringify(SOLO_MANIFEST, null, 2))
    await writeFile('CLAUDE.md', '# acme\n\n## Git Workflow\n\n- main\n\n## Workflow System\n\nOld solo section.\n\n## Development Commands\n\n- npm test\n')
  })

  afterEach(async () => {
    logSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(projectDir, { recursive: true, force: true }).catch(() => {})
    await rm(HOME_DIR, { recursive: true, force: true }).catch(() => {})
  })

  it('solo → team: manifest extended, docs regenerated, single CLAUDE.md section', async () => {
    await workflowCommand('use', 'saasfoundry')

    const manifest = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
    expect(manifest.workflow.template).toBe('SaaSFoundry AI Workflow')
    expect(manifest.workflow.statuses).toHaveLength(7)
    expect(manifest.workflow.statuses.map((s: { name: string }) => s.name)).toContain('Human Testing')
    // In-place: tool, URL and branches survive the upgrade
    expect(manifest.workflow.tool).toBe('github-projects')
    expect(manifest.workflow.workingBranch).toBe('main')

    const statusFiles = await readdir(join(projectDir, '.claude', 'skills', 'sf-workflow', 'statuses'))
    expect(statusFiles).toContain('5-human-testing.md')
    expect(statusFiles.filter((f) => /^\d-/.test(f))).toHaveLength(7)

    const claudeMd = await readFile('CLAUDE.md', 'utf8')
    expect(claudeMd.match(/## Workflow System/g)).toHaveLength(1)
    expect(claudeMd).not.toContain('Old solo section.')
  })

  it('team → solo downgrade follows the same in-place path', async () => {
    await workflowCommand('use', 'saasfoundry')
    await workflowCommand('use', 'solo')

    const manifest = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
    expect(manifest.workflow.template).toBe('SaaSFoundry Solo')
    expect(manifest.workflow.statuses).toHaveLength(5)

    const statusFiles = await readdir(join(projectDir, '.claude', 'skills', 'sf-workflow', 'statuses'))
    expect(statusFiles).not.toContain('5-human-testing.md')
    expect(statusFiles.filter((f) => /^\d-/.test(f))).toHaveLength(5)
  })

  // #1233 — the switch rebuilt `workflow` from a field list without `releaseBranch` and `localCi`,
  // so moving between presets silently dropped the release branch and the local CI gate.
  describe('fields the switch keeps', () => {
    const LOCAL_CI = { requiredStatuses: ['local-format', 'local-lint', 'local-build', 'local-unit'] }
    // The spelling of this repository's own board and manifest: lower-case after the first word.
    const TEAM_STATUSES = [
      { name: 'Backlog', color: 'GRAY' },
      { name: 'Ready', color: 'YELLOW' },
      { name: 'In progress', color: 'BLUE' },
      { name: 'AI testing', color: 'PURPLE' },
      { name: 'Human testing', color: 'ORANGE' },
      { name: 'In review', color: 'PINK' },
      { name: 'Done', color: 'GREEN' }
    ]
    const TEAM_WORKFLOW = {
      ...SOLO_MANIFEST.workflow,
      template: 'SaaSFoundry AI',
      workingBranch: 'develop',
      prTargetBranch: 'develop',
      releaseBranch: 'master',
      localCi: LOCAL_CI,
      requireCodeReview: true,
      branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
      commitFormat: { pattern: '<type>(#<ticket>): <description>', requireTicket: true },
      statuses: TEAM_STATUSES
    }
    const writeWorkflow = async (workflow: Record<string, unknown>) => writeFile('.saasfoundry.json', JSON.stringify({ ...SOLO_MANIFEST, workflow }, null, 2))
    const manifestWorkflow = async () => JSON.parse(await readFile('.saasfoundry.json', 'utf8')).workflow
    const statusNames = (workflow: { statuses: { name: string }[] }) => workflow.statuses.map((s) => s.name)

    const expectDeclaredFieldsKept = (workflow: Record<string, unknown>) => {
      expect(workflow.releaseBranch).toBe('master')
      expect(workflow.localCi).toEqual(LOCAL_CI)
      expect(workflow.workingBranch).toBe('develop')
      expect(workflow.prTargetBranch).toBe('develop')
      expect(workflow.requireCodeReview).toBe(true)
      expect(workflow.branchNaming).toEqual(TEAM_WORKFLOW.branchNaming)
      expect(workflow.commitFormat).toEqual(TEAM_WORKFLOW.commitFormat)
      expect(workflow.projectUrl).toBe(SOLO_MANIFEST.workflow.projectUrl)
      expect(workflow.tool).toBe('github-projects')
    }

    it('team → solo keeps releaseBranch, localCi and every other declared field', async () => {
      await writeWorkflow(TEAM_WORKFLOW)

      await workflowCommand('use', 'solo')

      const workflow = await manifestWorkflow()
      expect(workflow.template).toBe('SaaSFoundry Solo')
      expect(workflow.statuses).toHaveLength(5)
      expect(workflow.validated).toBe(false)
      expectDeclaredFieldsKept(workflow)
    })

    it('solo → team keeps releaseBranch, localCi and every other declared field', async () => {
      await writeWorkflow({ ...TEAM_WORKFLOW, template: 'SaaSFoundry Solo', statuses: SOLO_MANIFEST.workflow.statuses })

      await workflowCommand('use', 'saasfoundry')

      const workflow = await manifestWorkflow()
      expect(workflow.template).toBe('SaaSFoundry AI Workflow')
      expect(workflow.statuses).toHaveLength(7)
      expectDeclaredFieldsKept(workflow)
    })

    it('a round trip team → solo → team leaves releaseBranch and localCi as they were', async () => {
      await writeWorkflow(TEAM_WORKFLOW)

      await workflowCommand('use', 'solo')
      await workflowCommand('use', 'saasfoundry')

      expectDeclaredFieldsKept(await manifestWorkflow())
    })

    // Status matching is case-insensitive end to end: `updateGitHubProjectStatuses` compares lower-cased names and
    // keeps the board's option, and `workflow-cli.sh` / `github-projects-cli.sh` lower-case the target before every
    // guard and resolve the option id with `ascii_downcase`. The switch keeps the project's spelling too, so the
    // manifest, the regenerated docs and the board keep naming a status the same way.
    it("keeps the project's spelling of a status the target preset names with another case", async () => {
      await writeWorkflow(TEAM_WORKFLOW)

      await workflowCommand('use', 'solo')
      expect(statusNames(await manifestWorkflow())).toEqual(['Backlog', 'In progress', 'AI testing', 'In review', 'Done'])

      await workflowCommand('use', 'saasfoundry')
      expect(statusNames(await manifestWorkflow())).toEqual(['Backlog', 'Ready', 'In progress', 'AI testing', 'Human Testing', 'In review', 'Done'])
    })

    // #1432 — the line settings are fields the switch must not rebuild: `lines` survives like `localCi`, and the milestone
    // and stream patterns survive inside a `branchNaming` that a template may have recorded without them.
    describe('the line settings (#1432)', () => {
      const LINES = {
        sync: 'merge',
        land: 'rebase',
        streams: [
          { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] },
          { name: 'platform', label: 'Platform' }
        ]
      }
      const NAMING = { ...TEAM_WORKFLOW.branchNaming, milestone: 'ms/{version}', stream: 's/{name}' }
      const WITH_LINES = { ...TEAM_WORKFLOW, branchNaming: NAMING, lines: LINES }

      const expectLinesKept = (workflow: Record<string, unknown>) => {
        expect(workflow.lines).toEqual(LINES)
        expect(workflow.branchNaming).toEqual(NAMING)
      }

      it('team → solo keeps lines and the milestone and stream patterns', async () => {
        await writeWorkflow(WITH_LINES)

        await workflowCommand('use', 'solo')

        const workflow = await manifestWorkflow()
        expect(workflow.template).toBe('SaaSFoundry Solo')
        expectLinesKept(workflow)
      })

      it('solo → team keeps lines and the milestone and stream patterns', async () => {
        await writeWorkflow({ ...WITH_LINES, template: 'SaaSFoundry Solo', statuses: SOLO_MANIFEST.workflow.statuses })

        await workflowCommand('use', 'saasfoundry')

        expectLinesKept(await manifestWorkflow())
      })

      it('a round trip team → solo → team leaves them as they were', async () => {
        await writeWorkflow(WITH_LINES)

        await workflowCommand('use', 'solo')
        await workflowCommand('use', 'saasfoundry')

        expectLinesKept(await manifestWorkflow())
      })

      it('a manifest with no line setting is not given any by the switch: absent means the default', async () => {
        await writeWorkflow(TEAM_WORKFLOW)

        await workflowCommand('use', 'solo')

        const workflow = await manifestWorkflow()
        expect(workflow).not.toHaveProperty('lines')
        expect(workflow.branchNaming).toEqual(TEAM_WORKFLOW.branchNaming)
      })

      it('a saved template recorded before the patterns keeps the project milestone and stream patterns, and takes the ones it records', () => {
        const apply = (branchNaming: Record<string, string>) =>
          workflowAfterUse(
            WITH_LINES as Parameters<typeof workflowAfterUse>[0],
            { name: 'Mine', tool: 'github-projects', branchNaming, statuses: [{ name: 'Backlog' }, { name: 'Done' }], issueTypes: [] },
            'mine',
            SOLO_MANIFEST.workflow.projectUrl
          ) as unknown as Record<string, unknown>

        const older = apply({ feature: 'feat/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' })
        expect(older.branchNaming).toEqual({ ...NAMING, feature: 'feat/{N}-{description}' })
        expect(older.lines).toEqual(LINES)

        const newer = apply({ ...NAMING, milestone: 'line/{version}' })
        expect(newer.branchNaming).toEqual({ ...NAMING, milestone: 'line/{version}' })
        expect(newer.lines).toEqual(LINES)
      })

      it('a saved template on a project with no pattern of its own gets the template branch naming as it recorded it', () => {
        const workflow = workflowAfterUse(
          SOLO_MANIFEST.workflow as Parameters<typeof workflowAfterUse>[0],
          { name: 'Mine', tool: 'github-projects', branchNaming: { feature: 'feat/{N}' }, statuses: [{ name: 'Backlog' }], issueTypes: [] },
          'mine',
          SOLO_MANIFEST.workflow.projectUrl
        ) as unknown as Record<string, unknown>
        expect(workflow.branchNaming).toEqual({ feature: 'feat/{N}' })
      })
    })

    it('a saved template replaces only the conventions it recorded', () => {
      const workflow = workflowAfterUse(
        TEAM_WORKFLOW as Parameters<typeof workflowAfterUse>[0],
        { name: 'Mine', tool: 'github-projects', workingBranch: 'main', statuses: [{ name: 'Backlog' }, { name: 'Done' }], issueTypes: [] },
        'mine',
        SOLO_MANIFEST.workflow.projectUrl
      ) as unknown as Record<string, unknown>

      expect(workflow.template).toBe('Mine')
      expect(workflow.workingBranch).toBe('main')
      expect(workflow.prTargetBranch).toBe('develop')
      expect(workflow.releaseBranch).toBe('master')
      expect(workflow.localCi).toEqual(LOCAL_CI)
      expect(workflow.branchNaming).toEqual(TEAM_WORKFLOW.branchNaming)
      expect(workflow.issueTypes).toEqual([])
    })
  })

  // #1248 — a switch left the previous preset's status documents under `.agents/skills` with their baselines, the Solo
  // SKILL.md named the Team drafting documents, and `use` appended a "Workflow System" section and a listener copy to a
  // project that had its own rules.
  describe('a preset switch on a project with its harness (#1248)', () => {
    const SKILL = '.claude/skills/sf-workflow'
    const SHARED = '.agents/skills/sf-workflow'
    const TEAM_DOCS = [
      '1-backlog.md',
      '2-ready.md',
      '3-in-progress.md',
      '3a-ai-drafting.md',
      '3b-human-review.md',
      '3c-spawning.md',
      '4-ai-testing.md',
      '5-human-testing.md',
      '6-in-review.md',
      '7-done.md'
    ]
    const SOLO_DOCS = ['1-backlog.md', '2-in-progress.md', '2a-ai-drafting.md', '2b-human-review.md', '2c-spawning.md', '3-ai-testing.md', '4-in-review.md', '5-done.md']
    const AGENTS_MD =
      '# acme\n\nOur own rules, which `sf workflow use` must leave alone.\n\n<!-- saasfoundry:generated:start -->\n<!-- saasfoundry:generated:end -->\n\n## Our release rules\n\n- tag from main\n'
    const outsideRegion = (content: string) => content.replace(/<!-- saasfoundry:generated:start -->[\s\S]*<!-- saasfoundry:generated:end -->/, '<region/>')
    const readManifest = async () => JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
    const docs = async (dir: string) => (await readdir(join(projectDir, dir, 'statuses'))).filter((name) => name.endsWith('.md')).sort()
    const refresh = async () => {
      const { refreshAgents } = await import('../../../harness/agent-support')
      return refreshAgents({ targetPath: projectDir, scope: 'shared' })
    }
    const exists = (path: string) =>
      readFile(join(projectDir, path)).then(
        () => true,
        () => false
      )

    /** Every status document a skill copy names (`statuses/<doc>.md`, or a bare `<n>[a-c]-<slug>.md`) is in that copy. */
    const expectLinksResolve = async (dir: string) => {
      const installed = new Set(await docs(dir))
      const files = ['SKILL.md', ...[...installed].map((doc) => `statuses/${doc}`)]
      for (const file of files) {
        const content = await readFile(join(projectDir, dir, file), 'utf8')
        for (const [, doc] of content.matchAll(/(?:statuses\/|`)(\d[a-c]?-[a-z-]+\.md)/g)) expect({ file, doc, resolves: installed.has(doc) }).toEqual({ file, doc, resolves: true })
      }
    }

    /** No status document of the other preset in either copy, and no baseline without its file. */
    const expectNoOrphans = async (expected: string[]) => {
      expect(await docs(SKILL)).toEqual(expected)
      expect(await docs(SHARED)).toEqual(expected)
      const baselines = Object.keys((await readManifest()).fileHashes ?? {})
      for (const path of baselines) expect({ path, exists: await exists(path) }).toEqual({ path, exists: true })
      expect(baselines.filter((path) => path.startsWith(`${SHARED}/statuses/`)).sort()).toEqual(expected.map((doc) => `${SHARED}/statuses/${doc}`))
    }

    beforeEach(async () => {
      await rm('CLAUDE.md')
      await writeFile('AGENTS.md', AGENTS_MD)
      await writeFile(
        '.saasfoundry.json',
        JSON.stringify(
          { ...SOLO_MANIFEST, workflow: { ...SOLO_MANIFEST.workflow, template: 'SaaSFoundry AI Workflow' }, modules: { harness: { version: 4, agents: ['claude-code', 'codex'] } } },
          null,
          2
        )
      )
      // The harness as a Team project has it: the skill installed, and its shared copy projected with baselines.
      await workflowCommand('use', 'saasfoundry')
      await refresh()
    })

    it('Team → Solo → Team leaves no orphan document or baseline, resolvable links, and AGENTS.md as it was', async () => {
      await expectNoOrphans(TEAM_DOCS)
      const agentsMd = outsideRegion(await readFile('AGENTS.md', 'utf8'))
      expect(agentsMd).toBe(outsideRegion(AGENTS_MD))

      await workflowCommand('use', 'solo')
      const toSolo = await refresh()
      await expectNoOrphans(SOLO_DOCS)
      await expectLinksResolve(SKILL)
      await expectLinksResolve(SHARED)
      expect(toSolo.report.removed).toEqual(expect.arrayContaining([`${SHARED}/statuses/2-ready.md`, `${SHARED}/statuses/5-human-testing.md`]))
      expect(outsideRegion(await readFile('AGENTS.md', 'utf8'))).toBe(agentsMd)

      await workflowCommand('use', 'saasfoundry')
      await refresh()
      await expectNoOrphans(TEAM_DOCS)
      await expectLinksResolve(SKILL)
      await expectLinksResolve(SHARED)
      const final = await readFile('AGENTS.md', 'utf8')
      expect(outsideRegion(final)).toBe(agentsMd)
      expect(final).not.toContain('## Workflow System')
      expect(await exists('.github/workflows/pr-review-sync.yml')).toBe(false)
    })

    it('names the drafting documents of the installed preset in SKILL.md', async () => {
      await workflowCommand('use', 'solo')
      const skillMd = await readFile(join(projectDir, SKILL, 'SKILL.md'), 'utf8')
      expect(skillMd).toContain('`statuses/2a-ai-drafting.md`')
      expect(skillMd).toContain('`statuses/2c-spawning.md`')
      expect(skillMd).not.toMatch(/3[abc]-/)
      expect(skillMd).not.toContain('{{DRAFTING_STATUSES_LIST}}')
    })

    it('keeps an edited document of the previous preset instead of deleting it, and names it', async () => {
      await writeFile(join(projectDir, SKILL, 'statuses/5-human-testing.md'), '# Our own Human Testing checklist\n')
      await writeFile(join(projectDir, SHARED, 'statuses/2-ready.md'), '# Our own Ready notes\n')

      await workflowCommand('use', 'solo')
      const result = await refresh()

      // The Claude copy is set aside under a name the workflow CLI does not resolve.
      expect(await readFile(join(projectDir, SKILL, 'statuses/5-human-testing.md.saasfoundry.old'), 'utf8')).toBe('# Our own Human Testing checklist\n')
      expect(await exists(`${SKILL}/statuses/5-human-testing.md`)).toBe(false)
      expect(logSpy.mock.calls.flat().join('\n')).toContain(`${SKILL}/statuses/5-human-testing.md: edited`)
      // The edited shared copy stays, keeps its baseline, and every refresh names it.
      expect(await readFile(join(projectDir, SHARED, 'statuses/2-ready.md'), 'utf8')).toBe('# Our own Ready notes\n')
      expect((await readManifest()).fileHashes[`${SHARED}/statuses/2-ready.md`]).toBeDefined()
      expect(result.report.warnings).toContain(`${SHARED}/statuses/2-ready.md: no longer generated, and edited; kept. Merge what you still need, then delete it.`)
      // Its unedited mirror is removed with its baseline.
      expect(await exists(`${SHARED}/statuses/5-human-testing.md`)).toBe(false)
      expect((await readManifest()).fileHashes[`${SHARED}/statuses/5-human-testing.md`]).toBeUndefined()
    })

    it('leaves a status document no preset ships where it is', async () => {
      await writeFile(join(projectDir, SKILL, 'statuses/8-qa.md'), '# QA, a status of our own\n')

      await workflowCommand('use', 'solo')

      expect(await readFile(join(projectDir, SKILL, 'statuses/8-qa.md'), 'utf8')).toBe('# QA, a status of our own\n')
    })
  })

  // #821 — `use` took the board URL from a prompt only, so a scripted setup could not attach one
  describe('board', () => {
    const writeWorkflow = async (workflow: Record<string, unknown>) =>
      writeFile('.saasfoundry.json', JSON.stringify({ ...SOLO_MANIFEST, workflow: { ...SOLO_MANIFEST.workflow, ...workflow } }, null, 2))
    const manifestWorkflow = async () => JSON.parse(await readFile('.saasfoundry.json', 'utf8')).workflow
    const output = () => logSpy.mock.calls.flat().join('\n')

    it('keeps the current board without asking for it again', async () => {
      await workflowCommand('use', 'saasfoundry')

      expect(mockedPrompt).not.toHaveBeenCalled()
      expect((await manifestWorkflow()).projectUrl).toBe(SOLO_MANIFEST.workflow.projectUrl)
    })

    it('attaches the board passed with --project-url', async () => {
      await writeWorkflow({ projectUrl: undefined })

      await workflowCommand('use', 'solo', '--project-url', 'https://github.com/users/octo/projects/4')

      expect(mockedPrompt).not.toHaveBeenCalled()
      expect((await manifestWorkflow()).projectUrl).toBe('https://github.com/users/octo/projects/4')
    })

    it('leaves a workflow without a board, and says how to attach one, when nothing is known and no terminal can be asked', async () => {
      await writeWorkflow({ projectUrl: undefined })
      const isTTY = process.stdin.isTTY
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
      try {
        await workflowCommand('use', 'solo')
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true })
      }

      expect(mockedPrompt).not.toHaveBeenCalled()
      expect((await manifestWorkflow()).projectUrl).toBeUndefined()
      expect(output()).toContain('No github-projects board attached')
      expect(output()).toContain('sf workflow use solo --create-board')
    })

    it.each([
      [['solo', '--frobnicate'], 'Unknown option for `sf workflow use`: --frobnicate'],
      [['solo', '--project-url', 'https://github.com/acme/notulia'], 'is not a GitHub Projects URL'],
      [['solo', '--project-url', 'https://github.com/users/octo/projects/4', '--create-board'], 'are exclusive']
    ])('refuses %j and leaves the manifest unchanged', async (args, message) => {
      const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`exit ${code}`)
      }) as never)
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await expect(workflowCommand('use', ...args)).rejects.toThrow('exit 1')
        expect(errorSpy.mock.calls.flat().join('\n')).toContain(message)
        expect(await manifestWorkflow()).toEqual(SOLO_MANIFEST.workflow)
      } finally {
        exitSpy.mockRestore()
        errorSpy.mockRestore()
      }
    })
  })
})

// #1432 — `sf workflow validate` shows what the reader of the line settings cannot use: the CLI does not run the schema,
// so a hand-edited value would otherwise fall back to its default without a word.
describe('workflowConfigIssues: the line settings (#1432)', () => {
  const BASE = { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/9', workingBranch: 'develop', prTargetBranch: 'develop' }
  const issuesFor = (workflow: Record<string, unknown>) => workflowConfigIssues({ ...SOLO_MANIFEST, workflow: { ...BASE, ...workflow } } as unknown as Parameters<typeof workflowConfigIssues>[0])

  it('finds nothing to say about a manifest without the keys, or with valid ones', () => {
    expect(issuesFor({})).toEqual([])
    expect(
      issuesFor({
        branchNaming: { feature: 'feature/{N}-{description}', milestone: 'ms/{version}', stream: 's/{name}' },
        lines: { sync: 'merge', land: 'rebase', streams: [{ name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] }] }
      })
    ).toEqual([])
  })

  it('names a value that does not hold, with its remediation', () => {
    const issues = issuesFor({ lines: { sync: 'squash' } })
    expect(issues).toHaveLength(1)
    expect(issues[0].issue).toContain('workflow.lines.sync is "squash", which is not rebase or merge')
    expect(issues[0].issue).toContain('the default (rebase) applies')
    expect(issues[0].remediation).toContain('Set workflow.lines.sync to rebase or merge')
  })

  it('names every one, next to the other checks of the workflow block', () => {
    const issues = issuesFor({ workingBranch: undefined, lines: { land: 'fast-forward', streams: [{ name: 'Sky', label: 'S' }] }, branchNaming: { stream: 'stream/x' } })
    expect(issues.map((i) => i.issue)).toEqual([
      'Working branch not specified',
      expect.stringContaining('workflow.lines.land is "fast-forward"'),
      expect.stringContaining('workflow.lines.streams[0].name is "Sky"'),
      expect.stringContaining('workflow.branchNaming.stream is "stream/x"')
    ])
  })

  it('does not add anything to a project with no workflow block', () => {
    expect(workflowConfigIssues({ version: '1.0.0', structure: 'cli', projectName: 'acme' } as unknown as Parameters<typeof workflowConfigIssues>[0])).toEqual([
      expect.objectContaining({ issue: 'No workflow configuration found' })
    ])
  })
})

// #1575 — a ticket key field that does not hold stops every workflow script, so `sf workflow validate` names it.
describe('workflowConfigIssues: the ticket key (#1575)', () => {
  const BASE = { tool: 'jira', projectUrl: 'https://example.atlassian.net/browse/PROJ', workingBranch: 'develop', prTargetBranch: 'develop' }
  const issuesFor = (workflow: Record<string, unknown>) => workflowConfigIssues({ ...SOLO_MANIFEST, workflow: { ...BASE, ...workflow } } as unknown as Parameters<typeof workflowConfigIssues>[0])

  it.each([[{}], [{ ticketKey: { style: 'number' } }], [{ ticketKey: { style: 'key', projectKey: 'PROJ' } }]])('finds nothing to say about %j', (workflow) => {
    expect(issuesFor(workflow)).toEqual([])
  })

  it.each([
    [{ ticketKey: { style: 'key' } }, 'workflow.ticketKey.projectKey is not a project key'],
    [{ ticketKey: { style: 'keys', projectKey: 'PROJ' } }, 'workflow.ticketKey.style is neither "number" nor "key"'],
    [{ tool: 'github-projects', ticketKey: { style: 'key', projectKey: 'PROJ' } }, 'whose tickets are GitHub issue numbers'],
    [{ ticketKey: { style: 'number', projectKey: 'PROJ' } }, 'workflow.ticketKey.projectKey is set and workflow.ticketKey.style is "number"']
  ])('names what %j gets wrong, with a remediation', (workflow, issue) => {
    expect(issuesFor(workflow)).toEqual([{ issue: expect.stringContaining(issue), remediation: expect.any(String) }])
  })
})

// #1456 — the same for `ci.overflow`: an unusable value reads as "nothing overflows", and `sf workflow validate` says so.
describe('workflowConfigIssues: where the CI jobs may overflow (#1456)', () => {
  const BASE = { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/9', workingBranch: 'develop', prTargetBranch: 'develop' }
  const issuesFor = (ci?: unknown, workflow: Record<string, unknown> = {}) =>
    workflowConfigIssues({ ...SOLO_MANIFEST, workflow: { ...BASE, ...workflow }, ...(ci === undefined ? {} : { ci }) } as unknown as Parameters<typeof workflowConfigIssues>[0])

  it('finds nothing to say about a manifest without the key, or with the one this release accepts', () => {
    expect(issuesFor()).toEqual([])
    expect(issuesFor({})).toEqual([])
    expect(issuesFor({ overflow: { to: 'github', when: 'loaded' } })).toEqual([])
  })

  it('names a machine label, which no ci.resources declares yet, with its remediation', () => {
    const issues = issuesFor({ overflow: { to: 'mac-mini', when: 'loaded' } })
    expect(issues).toHaveLength(1)
    expect(issues[0].issue).toContain('ci.overflow.to is "mac-mini", which names a machine')
    expect(issues[0].issue).toContain('every job stays on this computer')
    expect(issues[0].remediation).toBe('Set ci.overflow.to to github in .saasfoundry.json, or remove ci.overflow.')
  })

  it('names every one, after the other checks of the workflow block', () => {
    const issues = issuesFor({ overflow: { when: 'always' } }, { workingBranch: undefined, lines: { sync: 'squash' } })
    expect(issues.map((i) => i.issue)).toEqual([
      'Working branch not specified',
      expect.stringContaining('workflow.lines.sync is "squash"'),
      expect.stringContaining('ci.overflow.to is missing'),
      expect.stringContaining('ci.overflow.when is "always"')
    ])
  })

  // ci lives beside the workflow block: a project with no workflow configured still has its ci.overflow read, and reported
  describe('a manifest with no workflow block', () => {
    const withoutWorkflow = (ci?: unknown) =>
      workflowConfigIssues({ ...SOLO_MANIFEST, workflow: undefined, ...(ci === undefined ? {} : { ci }) } as unknown as Parameters<typeof workflowConfigIssues>[0])

    it('says there is no workflow, and nothing else, when ci.overflow holds or is absent', () => {
      for (const ci of [undefined, {}, { overflow: { to: 'github', when: 'loaded' } }]) {
        expect(withoutWorkflow(ci).map((i) => i.issue)).toEqual(['No workflow configuration found'])
      }
    })

    it('reports an unusable ci.overflow after it, instead of leaving it unread', () => {
      const issues = withoutWorkflow({ overflow: { to: 'GitHub', when: 'always' } })
      expect(issues.map((i) => i.issue)).toEqual([
        'No workflow configuration found',
        expect.stringContaining('ci.overflow.to is "GitHub", did you mean github'),
        expect.stringContaining('ci.overflow.when is "always"')
      ])
    })
  })
})

// #1415 — the rest of the `ci` block: resources, policy and placement. The same reader reports them, once, in the order it reads them, with or
// without a workflow block, and a block that holds says nothing.
describe('workflowConfigIssues: where each kind of CI work runs (#1415)', () => {
  const BASE = { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/9', workingBranch: 'develop', prTargetBranch: 'develop' }
  const issuesFor = (ci?: unknown, workflow: Record<string, unknown> = {}) =>
    workflowConfigIssues({ ...SOLO_MANIFEST, workflow: { ...BASE, ...workflow }, ...(ci === undefined ? {} : { ci }) } as unknown as Parameters<typeof workflowConfigIssues>[0])
  const DEFAULT_CI = { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } }

  it('finds nothing to say about the block a project records by default, with or without an overflow', () => {
    expect(issuesFor(DEFAULT_CI)).toEqual([])
    expect(issuesFor({ ...DEFAULT_CI, overflow: { to: 'github', when: 'loaded' } })).toEqual([])
  })

  it('finds nothing to say about a machine that is declared, a policy that is fixed on it, and an overflow that names it', () => {
    const machine = { label: 'mac-mini', platform: 'macos', trusted: true, commitment: { maxCores: 4, windows: [{ days: ['mon'], from: '20:00', to: '07:00' }] } }
    expect(
      issuesFor({
        resources: { github: { plan: 'free' }, local: {}, machines: [machine] },
        policy: { mode: 'fixed', resource: 'mac-mini' },
        placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' },
        overflow: { to: 'mac-mini', when: 'loaded' }
      })
    ).toEqual([])
  })

  it('names a placement that names a resource nobody declared, with its remediation, once', () => {
    const issues = issuesFor({ placement: { prReady: 'mac-mini' } })
    expect(issues).toHaveLength(1)
    expect(issues[0].issue).toContain('ci.placement.prReady is "mac-mini", which is not a declared resource (github, local)')
    expect(issues[0].remediation).toContain('ci.placement.prReady')
  })

  it('names every one, in the order the reader reads them: resources, policy, placement, overflow', () => {
    const issues = issuesFor({ resources: { github: { plan: 'gold' } }, policy: { mode: 'sometimes' }, placement: { prReady: 'nowhere' }, overflow: { to: 'local', when: 'loaded' } })
    expect(issues.map((i) => i.issue)).toEqual([
      expect.stringContaining('ci.resources.github.plan is "gold"'),
      expect.stringContaining('ci.policy.mode is "sometimes"'),
      expect.stringContaining('ci.placement.prReady is "nowhere"'),
      expect.stringContaining('ci.overflow.to is "local"')
    ])
  })

  it('never echoes the value of a key a machine should not carry', () => {
    const issues = issuesFor({ resources: { machines: [{ label: 'mac-mini', platform: 'macos', trusted: true, host: '192.0.2.7' }] } })
    expect(issues).toHaveLength(1)
    expect(JSON.stringify(issues)).toContain('host')
    expect(JSON.stringify(issues)).not.toContain('192.0.2.7')
  })

  it('reports the block of a manifest with no workflow block as well, after the missing workflow', () => {
    const issues = workflowConfigIssues({ ...SOLO_MANIFEST, workflow: undefined, ci: { placement: { prReady: 'nowhere' } } } as unknown as Parameters<typeof workflowConfigIssues>[0])
    expect(issues.map((i) => i.issue)).toEqual(['No workflow configuration found', expect.stringContaining('ci.placement.prReady is "nowhere"')])
  })

  it('reports a ci that is not an object once', () => {
    const issues = issuesFor('x')
    expect(issues.filter((i) => i.issue.startsWith('ci is "x", which is not an object'))).toHaveLength(1)
  })
})

// #1416 — the hard constraints reach the same reader: what each kind needs is validated, and a kind that no resource can take, or a recorded one the
// constraints no longer give, is reported once with what to declare. The validation asks GitHub nothing: the visibility only matters to a fork.
describe('workflowConfigIssues: the hard constraints (#1416)', () => {
  const BASE = { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/9', workingBranch: 'develop', prTargetBranch: 'develop' }
  const issuesFor = (ci: unknown) => workflowConfigIssues({ ...SOLO_MANIFEST, workflow: BASE, ci } as unknown as Parameters<typeof workflowConfigIssues>[0])
  const mac = (label: string, trusted: boolean) => ({ label, platform: 'macos', arch: 'arm64', trusted })
  const PLACEMENT = { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-studio' }

  it('finds nothing to say about a need that holds and a placement that already follows it', () => {
    expect(
      issuesFor({
        resources: { github: {}, local: {}, machines: [mac('mac-mini', false), mac('mac-studio', true)] },
        needs: { release: { secrets: true, platform: 'macos' } },
        policy: { mode: 'fixed', resource: 'mac-mini' },
        placement: PLACEMENT
      })
    ).toEqual([])
  })

  it('names a need that does not hold, with its remediation, once, and reads the kind as needing nothing', () => {
    const issues = issuesFor({ needs: { release: { secrets: 'yes', platform: 'solaris' } } })
    expect(issues.map((i) => i.issue)).toEqual([expect.stringContaining('ci.needs.release.secrets is "yes"'), expect.stringContaining('ci.needs.release.platform is "solaris"')])
    expect(issues[0].remediation).toContain('ci.needs.release.secrets')
  })

  it('names a kind no resource can take once, with what to declare', () => {
    const issues = issuesFor({ needs: { release: { secrets: true } }, placement: { release: 'github' } })
    expect(issues).toHaveLength(1)
    expect(issues[0].issue).toContain('release builds cannot be placed: secrets-trusted: this work needs secrets, and GitHub is not trusted')
    expect(issues[0].remediation).toContain('Declare a trusted machine in ci.resources.machines, or set ci.resources.github.trusted to true')
  })

  it('names a recorded kind that the constraints no longer give, and says what to run', () => {
    const issues = issuesFor({
      resources: { github: {}, local: {}, machines: [mac('mac-mini', false), mac('mac-studio', true)] },
      needs: { release: { secrets: true } },
      policy: { mode: 'fixed', resource: 'mac-mini' },
      placement: { ...PLACEMENT, release: 'mac-mini' }
    })
    expect(issues).toHaveLength(1)
    expect(issues[0].issue).toContain('ci.placement.release is "mac-mini", which is not what fixed on mac-mini gives now (mac-studio)')
    expect(issues[0].remediation).toContain('sf ci policy set fixed mac-mini')
  })

  it('never reports a fork pull request: it is no part of the manifest, and the validation does not ask GitHub', () => {
    expect(
      issuesFor({ resources: { github: {}, local: {} }, policy: { mode: 'fixed', resource: 'local' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'local', release: 'local' } })
    ).toEqual([])
  })
})
