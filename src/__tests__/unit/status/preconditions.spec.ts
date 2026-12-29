import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { evaluatePreconditions } from '../../../status/preconditions'
import { templateAdapterPath } from '../../../utils/board-adapter-contract'
import type { StatusCli, StatusReport, StatusRoutingState, StatusTierAgent } from '../../../status/collect'
import type { DistTags } from '../../../status/release-channel'

function makeReport(overrides: Partial<StatusReport> = {}): StatusReport {
  return {
    projectRoot: '/tmp/demo',
    manifest: null,
    manifestPath: '/tmp/demo/.saasfoundry.json',
    git: { available: false },
    tools: [],
    checkedNetwork: false,
    installedSkills: [],
    ...overrides
  }
}

describe('evaluatePreconditions', () => {
  it('fails manifest precondition when .saasfoundry.json is missing', () => {
    const preconditions = evaluatePreconditions(makeReport())
    const manifest = preconditions.find((p) => p.name === 'manifest')
    expect(manifest?.status).toBe('fail')
    expect(manifest?.remediation).toContain('sf new')
  })

  it('warns when workflow tool is none', () => {
    const report = makeReport({
      manifest: {
        version: '1.0.0-beta',
        generatedAt: '2026-04-24T00:00:00Z',
        structure: 'monorepo',
        projectName: 'x',
        workflow: { tool: 'none' }
      }
    })
    const workflow = evaluatePreconditions(report).find((p) => p.name === 'workflow')
    expect(workflow?.status).toBe('warn')
  })

  it('marks srs ok when rootPage is configured', () => {
    const report = makeReport({
      manifest: {
        version: '1.0.0-beta',
        generatedAt: '2026-04-24T00:00:00Z',
        structure: 'monorepo',
        projectName: 'x',
        tools: { srs: { enabled: true, backend: 'notion', rootPage: { id: 'a', url: 'b', name: 'Root' } } }
      }
    })
    const srs = evaluatePreconditions(report).find((p) => p.name === 'srs')
    expect(srs?.status).toBe('ok')
    expect(srs?.details).toContain('Root')
  })

  it('warns when srs is enabled but rootPage is missing', () => {
    const report = makeReport({
      manifest: {
        version: '1.0.0-beta',
        generatedAt: '2026-04-24T00:00:00Z',
        structure: 'monorepo',
        projectName: 'x',
        tools: { srs: { enabled: true, backend: 'notion' } }
      }
    })
    const srs = evaluatePreconditions(report).find((p) => p.name === 'srs')
    expect(srs?.status).toBe('warn')
  })

  it('skips srs when the module is not installed', () => {
    const report = makeReport({
      manifest: {
        version: '1.0.0-beta',
        generatedAt: '2026-04-24T00:00:00Z',
        structure: 'monorepo',
        projectName: 'x'
      }
    })
    const srs = evaluatePreconditions(report).find((p) => p.name === 'srs')
    expect(srs?.status).toBe('skip')
    expect(srs?.remediation).toContain('sf update --add-modules srs')
  })

  it('warns on dirty working tree', () => {
    const report = makeReport({ git: { available: true, branch: 'feature/x', isClean: false } })
    const git = evaluatePreconditions(report).find((p) => p.name === 'git')
    expect(git?.status).toBe('warn')
  })

  it('skips gh check when not requested', () => {
    const report = makeReport()
    const gh = evaluatePreconditions(report).find((p) => p.name === 'gh')
    expect(gh?.status).toBe('skip')
  })

  // FR-CONFIG-ENGINE-07 (#448) AC1: a harness-profile manifest (structure 'cli',
  // modules.harness, configured workflow + SRS) reports OK preconditions — no
  // stack-specific check trips on the absence of email/db/s3 modules.
  it('reports ok preconditions on a harness-profile manifest', () => {
    const report = makeReport({
      git: { available: true, branch: 'develop', isClean: true },
      manifest: {
        version: '1.0.0-beta',
        generatedAt: '2026-06-17T00:00:00Z',
        structure: 'cli',
        projectName: 'notulia',
        modules: { harness: { version: 1 } },
        workflow: { tool: 'github-projects', projectUrl: 'https://github.com/users/octo/projects/1' },
        tools: { srs: { enabled: true, backend: 'notion', rootPage: { id: 'a', url: 'b', name: 'Root' } } }
      }
    })

    const preconditions = evaluatePreconditions(report)
    expect(preconditions.some((p) => p.status === 'fail')).toBe(false)
    expect(preconditions.find((p) => p.name === 'manifest')?.status).toBe('ok')
    expect(preconditions.find((p) => p.name === 'workflow')?.status).toBe('ok')
    expect(preconditions.find((p) => p.name === 'srs')?.status).toBe('ok')
    expect(preconditions.find((p) => p.name === 'git')?.status).toBe('ok')
  })

  // #833 — an empty repository with a workflow starts through the bootstrap command
  it('points an unborn branch of a workflow project at the bootstrap command', () => {
    const report = makeReport({
      git: { available: true, branch: 'main', unborn: true, isClean: false },
      manifest: {
        version: '1.0.0',
        generatedAt: '2026-10-04T00:00:00Z',
        structure: 'cli',
        projectName: 'acme',
        workflow: { tool: 'github-projects', projectUrl: 'https://github.com/users/acme/projects/1' }
      }
    })

    expect(evaluatePreconditions(report).find((p) => p.name === 'git')?.remediation).toContain('.claude/skills/sf-workflow/workflow-cli.sh bootstrap <ticket>')
  })

  // #821 — a non-interactive setup left `tool: github-projects` without a board and status said ok
  it('warns when the workflow tool has no board attached, with the command that attaches one', () => {
    const report = makeReport({
      git: { available: true, branch: 'main', isClean: true },
      manifest: { version: '1.0.0', generatedAt: '2026-10-02T00:00:00Z', structure: 'cli', projectName: 'acme', workflow: { tool: 'github-projects', template: 'SaaSFoundry Solo' } }
    })

    expect(evaluatePreconditions(report).find((p) => p.name === 'workflow')).toEqual({
      name: 'workflow',
      description: 'Workflow configured',
      status: 'warn',
      details: 'tool: github-projects, no board attached (workflow.projectUrl is empty)',
      remediation: 'Attach a board with `sf workflow use solo --project-url <url>`, or create one with `sf workflow use solo --create-board`.'
    })
  })

  // #1577 — a check of its own: `workflow` gives its first problem only (here the missing mapping), which would hide it
  describe('the site in a Jira manifest', () => {
    const checksOf = (workflow: Record<string, unknown>) =>
      evaluatePreconditions(makeReport({ manifest: { version: '1.6.0', generatedAt: '2026-12-26T00:00:00Z', structure: 'cli', projectName: 'acme', workflow } as unknown as StatusReport['manifest'] }))
    const siteOf = (workflow: Record<string, unknown>) => checksOf(workflow).find((p) => p.name === 'jira-site')

    it('warns that there is one, with what to do, and never which one', () => {
      const checks = checksOf({ tool: 'jira', projectUrl: 'https://your-domain.atlassian.net/browse/PROJ' })
      const site = checks.find((p) => p.name === 'jira-site')

      expect(checks.find((p) => p.name === 'workflow')?.status).toBe('warn')
      expect(site?.status).toBe('warn')
      expect(site?.remediation).toBe('Run `sf update`: it writes the project key and removes the URL.')
      expect(JSON.stringify(checks)).not.toContain('your-domain')
    })

    it('says what to do by hand when the URL names no key that sf update can read', () => {
      const site = siteOf({ tool: 'jira', projectUrl: 'https://your-domain.atlassian.net/browse/proj' })
      expect(site?.remediation).toBe('Remove `workflow.projectUrl` from `.saasfoundry.json`. Set the project key with `sf workflow set-ticket-key <KEY>`.')
    })

    it('asks for no key where there is one', () => {
      const site = siteOf({ tool: 'jira', projectUrl: 'https://your-domain.atlassian.net/browse/OTHER', ticketKey: { style: 'key', projectKey: 'PROJ' } })
      expect(site?.remediation).toBe('Remove `workflow.projectUrl` from `.saasfoundry.json`.')
    })

    it('is ok without one, and is not listed for another tool or without a manifest', () => {
      expect(siteOf({ tool: 'jira' })?.status).toBe('ok')
      expect(siteOf({ tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/1' })).toBeUndefined()
      expect(evaluatePreconditions(makeReport()).find((p) => p.name === 'jira-site')).toBeUndefined()
    })
  })

  // #1503 — a workflow tool whose adapter declares no contract (no `capabilities` command) is refused by every workflow script
  describe('the adapter contract of the workflow tool', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sf-contract-precond-'))
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    const reportFor = (tool: 'github-projects' | 'jira' | 'notion' | 'linear' | 'none') =>
      makeReport({
        projectRoot: dir,
        git: { available: true, branch: 'main', isClean: true },
        manifest: {
          version: '1.0.0',
          generatedAt: '2026-12-22T00:00:00Z',
          structure: 'cli',
          projectName: 'acme',
          workflow: { tool, projectUrl: 'https://github.com/orgs/FakeOrg/projects/1', template: 'SaaSFoundry Solo' }
        }
      })
    const workflowOf = (report: StatusReport) => evaluatePreconditions(report).find((p) => p.name === 'workflow')
    const install = (tool: string, source: string) => {
      const folder = join(dir, '.claude', 'skills', `sf-tool-${tool}`)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, `${tool}-cli.sh`), source)
    }

    it.each(['notion', 'linear'] as const)('fails for %s, says what the scripts do, and names the tools that can be used', (tool) => {
      const workflow = workflowOf(reportFor(tool))

      expect(workflow?.status).toBe('fail')
      expect(workflow?.details).toContain(`tool: ${tool}`)
      expect(workflow?.details).toContain('declares no contract')
      expect(workflow?.remediation).toContain('Supported today: github-projects, jira')
      expect(workflow?.remediation).toContain('sf workflow use')
    })

    it('fails before it looks for a board: a tool the scripts refuse is not a board to attach', () => {
      const report = reportFor('linear')
      report.manifest!.workflow!.projectUrl = undefined

      expect(workflowOf(report)?.status).toBe('fail')
    })

    it('stays ok for github-projects, whether its adapter is installed with the contract or not installed yet', () => {
      expect(workflowOf(reportFor('github-projects'))?.status).toBe('ok')

      install('github-projects', readFileSync(templateAdapterPath('github-projects'), 'utf8'))
      expect(workflowOf(reportFor('github-projects'))?.status).toBe('ok')
    })

    it('warns for a GitHub adapter that predates the contract: the scripts keep working with it, and `sf update` refreshes it', () => {
      install('github-projects', '#!/bin/bash\ncase "$1" in\n  create-ticket) echo ok ;;\nesac\n')

      const workflow = workflowOf(reportFor('github-projects'))

      expect(workflow?.status).toBe('warn')
      expect(workflow?.details).toContain('predates the adapter contract')
      expect(workflow?.remediation).toContain('sf update')
      expect(workflow?.remediation).toContain('.saasfoundry.new')
    })

    // The report was `ok` for any adapter whose text had a `capabilities` case, whatever it declared: the script refuses what it cannot read
    const declaring = (declaration: object) => `#!/bin/bash\ncmd_capabilities() {\n  cat <<'JSON'\n${JSON.stringify(declaration)}\nJSON\n}\ncase "$1" in\n  capabilities) cmd_capabilities ;;\nesac\n`
    const CORE = ['status', 'update-status', 'get-labels', 'get-issue-type', 'get-parent', 'list-incomplete-children']

    it('fails for an adapter whose declaration is of another contract version: the scripts refuse every ticket command of it', () => {
      install('github-projects', declaring({ contract: 2, commands: CORE }))

      const workflow = workflowOf(reportFor('github-projects'))

      expect(workflow?.status).toBe('fail')
      expect(workflow?.details).toContain('declares a contract the workflow scripts cannot read')
      expect(workflow?.details).toContain('contract 2 is declared, and the workflow script reads contract 1')
      expect(workflow?.remediation).toContain('sf update')
    })

    it('fails for an adapter whose declaration is no contract at all', () => {
      install('github-projects', declaring({}))

      expect(workflowOf(reportFor('github-projects'))?.status).toBe('fail')
    })

    // The script refuses a GitHub adapter that answers `capabilities` with text that is no contract, as it refuses any other: only an adapter without the command is legacy
    it('fails for a GitHub adapter that declares text that is no JSON, as the scripts refuse it, and does not take it for one that predates the contract', () => {
      install('github-projects', '#!/bin/bash\ncmd_capabilities() {\n  cat <<\'JSON\'\nnot json at all\nJSON\n}\ncase "$1" in\n  capabilities) cmd_capabilities ;;\nesac\n')

      const workflow = workflowOf(reportFor('github-projects'))

      expect(workflow?.status).toBe('fail')
      expect(workflow?.details).toContain('declares a contract the workflow scripts cannot read')
      expect(workflow?.details).not.toContain('predates')
    })

    it('warns for an adapter that lacks a core command only some moves read, names it, and says the other commands work', () => {
      install('github-projects', declaring({ contract: 1, commands: CORE.filter((command) => command !== 'get-parent') }))

      const workflow = workflowOf(reportFor('github-projects'))

      expect(workflow?.status).toBe('warn')
      expect(workflow?.details).toContain("does not declare 'get-parent'")
      expect(workflow?.details).toContain('and the others work')
      expect(workflow?.remediation).toContain('sf update')
    })

    // `update-status` asks for these three whatever the target: with one missing, no ticket moves, and a project that cannot move one is not a warning
    it.each(['status', 'update-status', 'get-labels'])('fails for an adapter that does not declare %s, which every move of a ticket reads', (missing) => {
      install('github-projects', declaring({ contract: 1, commands: CORE.filter((command) => command !== missing) }))

      const workflow = workflowOf(reportFor('github-projects'))

      expect(workflow?.status).toBe('fail')
      expect(workflow?.details).toContain(`does not declare '${missing}'`)
      expect(workflow?.details).toContain('no ticket can move')
      expect(workflow?.remediation).toContain('sf update')
    })

    it('fails for it before it looks for a board, and names only what blocks when other commands are missing too', () => {
      install('github-projects', declaring({ contract: 1, commands: CORE.filter((command) => command !== 'get-labels' && command !== 'get-parent') }))
      const report = reportFor('github-projects')
      report.manifest!.workflow!.projectUrl = undefined

      const workflow = workflowOf(report)

      expect(workflow?.status).toBe('fail')
      expect(workflow?.details).toContain("does not declare 'get-labels'")
      expect(workflow?.details).toContain("'get-parent'")
    })

    it('stays ok for an adapter that declares the version and every core command', () => {
      install('github-projects', declaring({ contract: 1, commands: CORE }))

      const workflow = workflowOf(reportFor('github-projects'))

      expect(workflow?.status).toBe('ok')
      expect(workflow?.details).toBe('tool: github-projects')
    })

    it('says the legacy GitHub adapter keeps working only because it is the one the scripts let through', () => {
      install('github-projects', '#!/bin/bash\ncase "$1" in\n  create-ticket) echo ok ;;\nesac\n')

      expect(workflowOf(reportFor('github-projects'))?.details).toContain('as they do only for this adapter')
    })

    it('leaves the tool none as it was: a warn for no workflow tool, never a failure of a contract', () => {
      const workflow = workflowOf(reportFor('none'))

      expect(workflow?.status).toBe('warn')
      expect(workflow?.details).toBe('No workflow tool configured')
    })

    it('never runs the adapter: a script that would fail loudly is only read', () => {
      install('github-projects', '#!/bin/bash\ntouch ran-the-adapter\ncase "$1" in\n  capabilities) echo "{}" ;;\nesac\n')

      const workflow = workflowOf(reportFor('github-projects'))

      expect(workflow?.status).toBe('ok')
      // the text does not say what it declares, so the report does not say it is valid
      expect(workflow?.details).toContain('only known once it runs')
      expect(existsSync(join(dir, 'ran-the-adapter'))).toBe(false)
    })
  })
})

/**
 * #587 — `sf status` knew the manifest, the workflow, the SRS and the git tree, and none of
 * those is the reason a generated project fails to start.
 *
 * A user hit a taken port and read four `ok`s, then 219 TypeScript errors that never
 * mentioned a port: the port stopped `initAndStartDb`, so `db:setup:dev` never ran, so no
 * Prisma client was generated, so every `@/generated/prisma` import failed.
 *
 * These tests use a real temp directory rather than a mock of `fs`: what is being checked is
 * whether a path exists, and a stub of that answer is a stub of the conclusion.
 */
describe('runtime preconditions (#587)', () => {
  let dir: string

  const generated = (structure: 'monorepo' | 'multirepo', overrides: Record<string, unknown> = {}) => ({
    version: '1.0.0-beta',
    generatedAt: '2026-08-31T00:00:00Z',
    structure,
    projectName: 'demo',
    modules: { email: { provider: 'none' as const, version: 1 }, s3Setup: 'manual' as const, dbSetup: 'docker' as const, includeAnalytics: false, advancedSkills: [] },
    ...overrides
  })

  const evaluate = (report: Partial<StatusReport>) => evaluatePreconditions(makeReport({ projectRoot: dir, ...report }))
  const find = (report: Partial<StatusReport>, name: string) => evaluate(report).find((p) => p.name === name)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-runtime-precond-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  describe('on the CLI itself, they are not applicable', () => {
    it.each(['dependencies', 'database', 'ormClient'])('%s is skip, never fail', (name) => {
      const p = find({ manifest: { version: '1', generatedAt: 'x', structure: 'cli', projectName: 'sf' } }, name)

      expect(p?.status).toBe('skip')
      expect(p?.details).toBe('Not a generated project')
    })

    it.each(['dependencies', 'database', 'ormClient'])('%s is skip when there is no manifest at all', (name) => {
      expect(find({}, name)?.status).toBe('skip')
    })
  })

  describe('dependencies', () => {
    it('fails per app in multirepo, naming an install for each', () => {
      const p = find({ manifest: generated('multirepo') }, 'dependencies')

      expect(p?.status).toBe('fail')
      expect(p?.remediation).toBe('sf resume   (or: npm install --prefix apps/demo-api && npm install --prefix apps/demo-web)')
    })

    it('fails at the root in monorepo, where the install actually happens', () => {
      const p = find({ manifest: generated('monorepo') }, 'dependencies')

      expect(p?.status).toBe('fail')
      expect(p?.remediation).toBe('sf resume   (or: npm install)')
    })

    it('passes once the directories exist', () => {
      mkdirSync(join(dir, 'apps/demo-api/node_modules'), { recursive: true })
      mkdirSync(join(dir, 'apps/demo-web/node_modules'), { recursive: true })

      expect(find({ manifest: generated('multirepo') }, 'dependencies')?.status).toBe('ok')
    })

    it('still fails when only one of the two is installed', () => {
      mkdirSync(join(dir, 'apps/demo-api/node_modules'), { recursive: true })
      const p = find({ manifest: generated('multirepo') }, 'dependencies')

      expect(p?.status).toBe('fail')
      expect(p?.remediation).toBe('sf resume   (or: npm install --prefix apps/demo-web)')
    })
  })

  describe('database', () => {
    it("is not this project's concern when it does not host one", () => {
      const manifest = generated('multirepo', { modules: { email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'credentials', includeAnalytics: false, advancedSkills: [] } })
      const p = find({ manifest }, 'database')

      expect(p?.status).toBe('skip')
      expect(p?.details).toContain('credentials')
    })

    /** Unreached is not unreachable — the distinction recap.sh already draws elsewhere. */
    it('is skip, not fail, when nobody asked', () => {
      const p = find({ manifest: generated('multirepo') }, 'database')

      expect(p?.status).toBe('skip')
      // An option that exists: the database is asked unless --no-network is given
      expect(p?.details).toBe('Not checked (run `sf status` without --no-network)')
    })

    it('fails on the port the project actually chose, not on 5435 by assumption', () => {
      const manifest = generated('multirepo', { ports: { db: 5436, api: 3501, web: 5174 } })
      const p = find({ manifest, database: { port: 5436, reachable: false } }, 'database')

      expect(p?.status).toBe('fail')
      expect(p?.details).toContain('5436')
      expect(p?.remediation).toBe('sf resume   (or: docker compose -f apps/demo-api/docker-compose.dev-services.yml up -d db-dev)')
    })

    it('passes when it answers', () => {
      expect(find({ manifest: generated('multirepo'), database: { port: 5435, reachable: true } }, 'database')?.status).toBe('ok')
    })
  })

  describe('ORM client', () => {
    it('fails and names the import that will not resolve', () => {
      const p = find({ manifest: generated('multirepo') }, 'ormClient')

      expect(p?.status).toBe('fail')
      expect(p?.details).toContain('@/generated/prisma')
      expect(p?.remediation).toBe('sf resume   (or: npm run db:setup:dev --prefix apps/demo-api)')
    })

    it('looks under apps/api in a monorepo', () => {
      const p = find({ manifest: generated('monorepo') }, 'ormClient')

      expect(p?.remediation).toBe('sf resume   (or: npm run db:setup:dev --prefix apps/api)')
    })

    it('passes once the client is generated', () => {
      mkdirSync(join(dir, 'apps/demo-api/src/generated/prisma'), { recursive: true })

      expect(find({ manifest: generated('multirepo') }, 'ormClient')?.status).toBe('ok')
    })
  })

  describe('every remediation runs as printed', () => {
    /**
     * The half of #582 that was missing: the old message said
     * `docker compose -f <other-project>/…` — a placeholder a human must resolve and an
     * agent can do nothing with.
     */
    it('leads with the one command that does all of it (#588)', () => {
      const manifest = generated('multirepo', { ports: { db: 5436, api: 3501, web: 5174 } })
      const remediations = evaluate({ manifest, database: { port: 5436, reachable: false } })
        .filter((p) => p.status === 'fail' && p.remediation)
        .map((p) => p.remediation as string)

      // `sf resume` knows the topology; the literal stays beside it so the line remains
      // actionable without the CLI on PATH.
      for (const remediation of remediations) expect(remediation.startsWith('sf resume')).toBe(true)
    })

    it('contains no placeholder to interpret', () => {
      const manifest = generated('multirepo', { ports: { db: 5436, api: 3501, web: 5174 } })
      const remediations = evaluate({ manifest, database: { port: 5436, reachable: false } })
        .filter((p) => p.status === 'fail' && p.remediation)
        .map((p) => p.remediation as string)

      expect(remediations.length).toBeGreaterThan(0)
      for (const remediation of remediations) {
        expect(remediation).not.toMatch(/<[^>]+>/)
        expect(remediation).not.toContain('...')
      }
    })

    it('reports the whole scenario the ticket describes in three lines', () => {
      const manifest = generated('multirepo', { ports: { db: 5436, api: 3501, web: 5174 } })
      const runtime = evaluate({ manifest, database: { port: 5436, reachable: false } }).filter((p) => ['dependencies', 'database', 'ormClient'].includes(p.name))

      expect(runtime.map((p) => `${p.status} ${p.name}`)).toEqual(['fail dependencies', 'fail database', 'fail ormClient'])
    })
  })

  // #840 — gh prefers an `upstream` remote over `origin` unless a default is recorded.
  describe('GitHub CLI repository', () => {
    const git = (remotes: Record<string, string>, ghDefaultRemote?: string) => ({ available: true, branch: 'develop', remotes, ghDefaultRemote })
    const ghRepository = (report: StatusReport) => evaluatePreconditions(report).find((p) => p.name === 'ghRepository')

    it('warns when an upstream remote would take gh away from origin', () => {
      const check = ghRepository(makeReport({ git: git({ origin: 'me/fork', upstream: 'them/original' }) }))
      expect(check?.status).toBe('warn')
      expect(check?.details).toContain('upstream remote (them/original), not origin (me/fork)')
      expect(check?.remediation).toBe('gh repo set-default me/fork')
    })

    it('is satisfied by a recorded default pointing at origin', () => {
      expect(ghRepository(makeReport({ git: git({ origin: 'me/fork', upstream: 'them/original' }, 'origin') }))?.status).toBe('ok')
    })

    it('warns about a recorded default pointing elsewhere', () => {
      expect(ghRepository(makeReport({ git: git({ origin: 'me/fork', upstream: 'them/original' }, 'upstream') }))?.status).toBe('warn')
    })

    it('is satisfied when origin is the only GitHub remote', () => {
      expect(ghRepository(makeReport({ git: git({ origin: 'me/app' }) }))?.status).toBe('ok')
    })

    it('is not reported without an origin on GitHub', () => {
      expect(ghRepository(makeReport({ git: git({}) }))).toBeUndefined()
      expect(ghRepository(makeReport())).toBeUndefined()
    })
  })
})

describe('instruction preconditions (#939)', () => {
  const find = (report: StatusReport, name: string) => evaluatePreconditions(report).find((p) => p.name === name)

  it('skips every instruction check when the declaration could not be read', () => {
    const report = makeReport({ instructions: { shadowing: [] } })
    for (const name of ['instructionShadowing', 'claudeCodeVersion', 'codexInstructionSize']) expect(find(report, name)?.status).toBe('skip')
  })

  it('skips the checks of an agent that is not declared', () => {
    const report = makeReport({ instructions: { agents: ['codex'], shadowing: [], codexSizes: [] } })
    expect(find(report, 'instructionShadowing')).toMatchObject({ status: 'skip', details: 'claude-code is not declared (sf agents list)' })
    expect(find(report, 'claudeCodeVersion')?.status).toBe('skip')
    expect(find(report, 'codexInstructionSize')?.status).toBe('ok')
  })

  it('names each shadowing file and how to remove it, including one above the project', () => {
    const report = makeReport({ instructions: { agents: ['claude-code'], shadowing: ['/tmp/demo/CLAUDE.md', '/tmp/CLAUDE.md'], claudeCode: { version: '2.1.296' } } })
    const shadowing = find(report, 'instructionShadowing')
    expect(shadowing?.status).toBe('warn')
    expect(shadowing?.details).toContain('/tmp/demo/CLAUDE.md, /tmp/CLAUDE.md')
    expect(shadowing?.remediation).toContain('sf update')
    expect(shadowing?.remediation).toContain('Files above the project (/tmp/CLAUDE.md)')
  })

  it('warns on a Claude Code older than 2.1.277 and accepts that release', () => {
    const old = makeReport({ instructions: { agents: ['claude-code'], shadowing: [], claudeCode: { version: '2.1.276' } } })
    expect(find(old, 'claudeCodeVersion')).toMatchObject({ status: 'warn', remediation: expect.stringContaining('claude update') })
    const current = makeReport({ instructions: { agents: ['claude-code'], shadowing: [], claudeCode: { version: '2.1.277' } } })
    expect(find(current, 'claudeCodeVersion')).toMatchObject({ status: 'ok', details: '2.1.277' })
    const missing = makeReport({ instructions: { agents: ['claude-code'], shadowing: [], claudeCode: { reason: '`claude` not found on PATH' } } })
    expect(find(missing, 'claudeCodeVersion')).toMatchObject({ status: 'skip', details: '`claude` not found on PATH' })
  })

  it('warns when Codex would load more than 32 KiB, naming the files counted', () => {
    const report = makeReport({
      instructions: {
        agents: ['codex'],
        shadowing: [],
        codexSizes: [
          { directory: '.', bytes: 20000, files: ['AGENTS.md'] },
          { directory: 'apps/api', bytes: 40000, files: ['AGENTS.md', 'apps/api/AGENTS.md'] }
        ]
      }
    })
    const size = find(report, 'codexInstructionSize')
    expect(size?.status).toBe('warn')
    expect(size?.details).toContain('apps/api loads 40000 bytes (AGENTS.md + apps/api/AGENTS.md)')
    expect(size?.details).not.toContain('20000')
    expect(size?.remediation).toContain('project_doc_max_bytes')
  })

  it('measures against the project_doc_max_bytes .codex/config.toml sets (#1154)', () => {
    const codexSizes = [{ directory: 'apps/api', bytes: 36024, files: ['AGENTS.md', 'apps/api/AGENTS.md'] }]
    const raised = find(makeReport({ instructions: { agents: ['codex'], shadowing: [], codexSizes, codexLimit: 49152 } }), 'codexInstructionSize')
    expect(raised).toMatchObject({ status: 'ok', description: expect.stringContaining('49152 bytes, .codex/config.toml') })
    expect(raised?.details).toContain('once Codex trusts the project')
    const tooLow = find(makeReport({ instructions: { agents: ['codex'], shadowing: [], codexSizes, codexLimit: 36000 } }), 'codexInstructionSize')
    expect(tooLow).toMatchObject({ status: 'warn', details: expect.stringContaining('past 36000 bytes') })
  })
})

describe('instruction references precondition (#1152)', () => {
  const find = (report: StatusReport) => evaluatePreconditions(report).find((p) => p.name === 'instructionReferences')
  const stale = (file: string, line: number, reference: string) => ({ file, line, reference, target: reference })

  it('is skipped when the declaration could not be read, so no instruction file was diagnosed', () => {
    expect(find(makeReport({ instructions: { shadowing: [] } }))).toMatchObject({ status: 'skip' })
    expect(find(makeReport())).toMatchObject({ status: 'skip' })
  })

  it('is satisfied when no AGENTS.md names a missing CLAUDE.md', () => {
    expect(find(makeReport({ instructions: { agents: ['codex'], shadowing: [], staleReferences: [] } }))?.status).toBe('ok')
  })

  it('names each mention of a missing CLAUDE.md with its file and line, factually', () => {
    const report = makeReport({
      instructions: { agents: ['claude-code'], shadowing: [], staleReferences: [stale('AGENTS.md', 32, 'CLAUDE.md'), stale('AGENTS.md', 221, 'apps/api/CLAUDE.md')] }
    })

    const references = find(report)
    expect(references?.status).toBe('warn')
    expect(references?.details).toBe('AGENTS.md:32 names CLAUDE.md; AGENTS.md:221 names apps/api/CLAUDE.md: those files do not exist')
    expect(references?.remediation).toContain('AGENTS.md that replaced the file')
  })

  it('lists the first five and counts the rest', () => {
    const many = Array.from({ length: 8 }, (_, index) => stale('AGENTS.md', index + 1, 'CLAUDE.md'))
    const references = find(makeReport({ instructions: { agents: ['claude-code'], shadowing: [], staleReferences: many } }))

    expect(references?.details?.match(/names CLAUDE\.md/g)).toHaveLength(5)
    expect(references?.details).toContain(', and 3 more')
  })

  it('says "that file does not exist" for a single mention', () => {
    const references = find(makeReport({ instructions: { agents: ['claude-code'], shadowing: [], staleReferences: [stale('apps/api/AGENTS.md', 7, 'CLAUDE.md')] } }))

    expect(references?.details).toBe('apps/api/AGENTS.md:7 names CLAUDE.md: that file does not exist')
  })
})

describe('tier agent precondition (#933)', () => {
  const routing = (state: Partial<StatusRoutingState> = {}): StatusRoutingState => ({
    gridVersion: 1,
    overrides: { kinds: [], tiers: [] },
    tierAgents: [],
    adjustment: 'on',
    adjustments: [],
    holds: [],
    capture: [],
    ...state
  })
  const find = (report: StatusReport) => evaluatePreconditions(report).find((p) => p.name === 'tierAgents')
  const agent = (state: StatusTierAgent['state'], name = 'build'): StatusTierAgent => ({ path: `.claude/agents/sf-${name}.md`, state })

  it('is skipped on a project without a harness, and when the routing could not be read', () => {
    expect(find(makeReport())).toMatchObject({ status: 'skip', details: 'No managed harness' })
    expect(find(makeReport({ routing: { error: 'Invalid local routing' } }))).toMatchObject({ status: 'skip' })
  })

  it('is skipped when no declared coding agent has a tier agent', () => {
    expect(find(makeReport({ routing: routing() }))).toMatchObject({ status: 'skip', details: expect.stringContaining('sf agents list') })
  })

  it('is ok when every tier agent is what the grid renders, and says which grid', () => {
    expect(find(makeReport({ routing: routing({ gridVersion: 3, tierAgents: [agent('ok'), agent('ok', 'fix')] }) }))).toEqual({
      name: 'tierAgents',
      description: 'Tier agents match the routing grid',
      status: 'ok',
      details: '2 match routing grid v3'
    })
  })

  it('warns about a missing or an outdated tier agent and sends both to a refresh', () => {
    const precondition = find(makeReport({ routing: routing({ tierAgents: [agent('missing'), agent('outdated', 'fix'), agent('ok', 'plan')] }) }))
    expect(precondition).toMatchObject({ status: 'warn', details: '.claude/agents/sf-build.md missing; .claude/agents/sf-fix.md outdated' })
    expect(precondition?.remediation).toBe('Run `sf agents refresh --scope shared` to regenerate the missing and outdated ones.')
  })

  it('warns about an edited tier agent: restore it or move the change to modules.harness.routing, then refresh', () => {
    const precondition = find(makeReport({ routing: routing({ tierAgents: [agent('edited'), agent('ok', 'fix')] }) }))
    expect(precondition).toMatchObject({ status: 'warn', details: '.claude/agents/sf-build.md edited' })
    expect(precondition?.remediation).toContain('Restore .claude/agents/sf-build.md, or move the change to modules.harness.routing in .saasfoundry.json, then run `sf agents refresh --scope shared`')
    expect(precondition?.remediation).toContain('A refresh never overwrites an edited tier agent')
    expect(precondition?.remediation).not.toContain('to regenerate the missing and outdated ones')
  })

  it('gives both remediations when edited and missing tier agents are mixed', () => {
    const precondition = find(makeReport({ routing: routing({ tierAgents: [agent('edited'), agent('missing', 'fix')] }) }))
    expect(precondition?.remediation).toContain('to regenerate the missing and outdated ones')
    expect(precondition?.remediation).toContain('Restore .claude/agents/sf-build.md')
  })

  it('warns, with what to fix, when the tier agents could not be compared with the grid', () => {
    const precondition = find(makeReport({ routing: routing({ tierAgentsIssue: "Invalid modules.harness.routing: routing.kinds.prose.tier 'x' is neither shipped nor declared" }) }))
    expect(precondition).toMatchObject({ status: 'warn', details: expect.stringContaining('could not be compared with routing grid v1') })
    expect(precondition?.remediation).toContain('Fix modules.harness.routing')
    expect(precondition?.remediation).toContain('sf agents refresh --scope shared')
  })
})

describe('capture errors precondition (#1105)', () => {
  const routing = (captureErrors?: StatusRoutingState['captureErrors']): StatusRoutingState => ({
    gridVersion: 1,
    overrides: { kinds: [], tiers: [] },
    tierAgents: [],
    adjustment: 'on',
    adjustments: [],
    holds: [],
    capture: [],
    ...(captureErrors ? { captureErrors } : {})
  })
  const find = (report: StatusReport) => evaluatePreconditions(report).find((p) => p.name === 'captureErrors')
  const SINCE = '2026-10-31T10:00:00.000Z'

  it('is skipped on a project without a harness, when the routing could not be read, and for a report built without the log', () => {
    expect(find(makeReport())).toMatchObject({ status: 'skip', details: 'No managed harness' })
    expect(find(makeReport({ routing: { error: 'Invalid local routing' } }))).toMatchObject({ status: 'skip', details: 'The routing could not be read' })
    expect(find(makeReport({ routing: routing() }))).toMatchObject({ status: 'skip', details: 'The capture error log was not read' })
  })

  it('is ok while the log holds no error of the last 7 days', () => {
    expect(find(makeReport({ routing: routing({ count: 0, since: SINCE }) }))).toEqual({
      name: 'captureErrors',
      description: 'Delegation capture records every run',
      status: 'ok',
      details: 'No capture error in the last 7 days'
    })
  })

  it('warns with the count and the last error, and says where the log is and what to run', () => {
    const precondition = find(
      makeReport({ routing: routing({ count: 3, since: SINCE, last: { at: '2026-11-06T09:00:00.000Z', host: 'codex', event: 'SubagentStop', stage: 'ledger', message: 'the ledger is locked' } }) })
    )
    expect(precondition).toMatchObject({
      status: 'warn',
      details: '3 capture errors in the last 7 days; last 2026-11-06T09:00:00.000Z (ledger): the ledger is locked'
    })
    expect(precondition?.remediation).toContain('capture-errors.jsonl')
    expect(precondition?.remediation).toContain('Git directory of the clone')
    expect(precondition?.remediation).toContain('sf agents routing report')
  })

  it('speaks of a single error in the singular, even without a last entry to name', () => {
    expect(find(makeReport({ routing: routing({ count: 1, since: SINCE }) }))).toMatchObject({ status: 'warn', details: '1 capture error in the last 7 days' })
  })
})

describe('the CLI preconditions (#1103)', () => {
  const manifest = (version: string, harness?: number): StatusReport['manifest'] => ({
    version,
    generatedAt: '2026-11-05T00:00:00Z',
    structure: 'cli',
    projectName: 'demo',
    ...(harness === undefined ? {} : { modules: { harness: { version: harness, managed: true } } })
  })
  const packageCli = (version: string, harnessCurrentVersion = 5): StatusCli => ({ version, channel: { channel: 'package' }, harnessCurrentVersion, sourceRepository: false })
  const names = (report: StatusReport) => evaluatePreconditions(report).map((p) => p.name)

  describe('cliVersion', () => {
    const find = (report: StatusReport) => evaluatePreconditions(report).find((p) => p.name === 'cliVersion')

    it('is left out when the caller did not say which CLI runs', () => {
      expect(names(makeReport({ manifest: manifest('1.1.0', 5) }))).not.toContain('cliVersion')
    })

    it('is skipped without a manifest', () => {
      expect(find(makeReport({ cli: packageCli('1.1.0') }))).toMatchObject({ status: 'skip', details: 'No manifest' })
    })

    it.each([
      ['the same version', '1.1.0', '1.1.0'],
      ['a newer version', '1.2.0', '1.1.0'],
      ['a release of a version the project got as a release candidate', '1.1.0', '1.1.0-rc.1']
    ])('is ok for %s', (_name, running, recorded) => {
      const precondition = find(makeReport({ cli: packageCli(running), manifest: manifest(recorded, 5) }))
      expect(precondition).toMatchObject({ status: 'ok' })
      expect(precondition?.details).toBe(`CLI ${running}; project last updated by ${recorded}`)
    })

    it('warns when the CLI is older than the one that last updated the project, and names both numbers and the channel', () => {
      const precondition = find(makeReport({ cli: packageCli('1.0.1'), manifest: manifest('1.1.0', 5) }))
      expect(precondition).toMatchObject({ status: 'warn', description: "SaaSFoundryAI CLI is not older than the project's harness" })
      expect(precondition?.details).toBe('CLI 1.0.1 is older than 1.1.0, the version that last updated this project (running 1.0.1, package)')
      expect(precondition?.remediation).toContain('npm install -D saasfoundryai-cli@1.1.0')
      expect(precondition?.remediation).toContain('npm install -g saasfoundryai-cli@latest')
    })

    it('warns when the project holds a newer harness than the CLI installs', () => {
      const precondition = find(makeReport({ cli: packageCli('1.1.0', 4), manifest: manifest('1.1.0', 5) }))
      expect(precondition).toMatchObject({ status: 'warn' })
      expect(precondition?.details).toContain("the project's harness is v5 and this CLI installs v4")
    })

    it('reports both problems together', () => {
      const precondition = find(makeReport({ cli: packageCli('1.0.1', 4), manifest: manifest('1.1.0', 5) }))
      expect(precondition?.details).toContain('is older than 1.1.0')
      expect(precondition?.details).toContain("the project's harness is v5")
    })

    it('reads a prerelease CLI as older than its release', () => {
      expect(find(makeReport({ cli: packageCli('1.1.0-rc.1'), manifest: manifest('1.1.0', 5) }))).toMatchObject({ status: 'warn' })
    })

    it('sends a development checkout to its own update and build, not to npm', () => {
      const cli: StatusCli = { version: '1.0.1', channel: { channel: 'checkout', path: '/src/sf', commit: 'abc1234' }, harnessCurrentVersion: 5, sourceRepository: false }
      const precondition = find(makeReport({ cli, manifest: manifest('1.1.0', 5) }))
      expect(precondition?.details).toContain('development checkout: /src/sf @ abc1234')
      expect(precondition?.remediation).toBe('Update the checkout at /src/sf (git pull) and run `npm run build` there.')
    })

    it('does not warn on a version it cannot compare, and says so', () => {
      const precondition = find(makeReport({ cli: packageCli('next'), manifest: manifest('1.1.0', 5) }))
      expect(precondition).toMatchObject({ status: 'ok' })
      expect(precondition?.details).toContain('could not be compared')
    })

    it('does not warn for a project without a harness block', () => {
      expect(find(makeReport({ cli: packageCli('1.1.0'), manifest: manifest('1.1.0') }))).toMatchObject({ status: 'ok' })
    })

    // #1401 — a project a release candidate last updated follows next: latest is older than it
    it('sends a project that a release candidate updated to the next channel, not to latest', () => {
      const precondition = find(makeReport({ cli: packageCli('1.5.0'), manifest: manifest('1.6.0-1', 5) }))
      expect(precondition).toMatchObject({ status: 'warn' })
      expect(precondition?.remediation).toContain('npm install -D saasfoundryai-cli@1.6.0-1')
      expect(precondition?.remediation).toContain('npm install -g saasfoundryai-cli@next')
      expect(precondition?.remediation).not.toContain('@latest')
    })
  })

  // #1401 — what the dist-tags say to a CLI, from the registry answer `collectStatus` carries
  describe('cliRelease', () => {
    const find = (report: StatusReport) => evaluatePreconditions(report).find((p) => p.name === 'cliRelease')
    const followed = (version: string, release: NonNullable<StatusCli['release']>): StatusReport =>
      makeReport({ checkedNetwork: true, cli: { ...packageCli(version), release }, manifest: manifest(version, 5) })
    const onNext = (version: string, distTags: DistTags) => followed(version, { channel: 'next', distTags })
    const onLatest = (version: string, distTags: DistTags) => followed(version, { channel: 'latest', distTags })

    it('is left out when no CLI is reported, when the registry was not asked (--no-network), and for a CLI with no channel', () => {
      expect(find(makeReport({ manifest: manifest('1.6.0-1', 5) }))).toBeUndefined()
      expect(find(makeReport({ cli: { ...packageCli('1.6.0-1'), release: { channel: 'next' } }, manifest: manifest('1.6.0-1', 5) }))).toBeUndefined()
      expect(find(makeReport({ cli: packageCli('1.6.0-1'), manifest: manifest('1.6.0-1', 5) }))).toBeUndefined()
    })

    it('is skipped, never failed, when the registry did not answer', () => {
      expect(find(followed('1.6.0-1', { channel: 'next', distTags: null }))).toMatchObject({ status: 'skip', details: 'npm registry not reached' })
    })

    describe('on the next channel', () => {
      it('warns that the public release is out, and leaves the installation to the developer', () => {
        const precondition = find(onNext('1.6.0-1', { latest: '1.6.0', next: '1.6.0-1' }))
        expect(precondition).toMatchObject({ status: 'warn', description: 'CLI is on the newest release of its npm channel' })
        expect(precondition?.details).toBe('the public release 1.6.0 is out, and this CLI 1.6.0-1 follows the next channel (npm: latest 1.6.0, next 1.6.0-1)')
        expect(precondition?.remediation).toContain('npm install -D saasfoundryai-cli@latest')
        expect(precondition?.remediation).toContain('then run `sf update`')
        expect(precondition?.remediation).toContain("the developer's decision")
      })

      it('warns that the public release is out when it is above the version the candidate leads to', () => {
        expect(find(onNext('1.6.0-2', { latest: '1.7.0', next: '1.7.0-1' }))).toMatchObject({ status: 'warn', details: expect.stringContaining('the public release 1.7.0 is out') })
      })

      it('warns that a newer candidate is out, with the command that moves to it', () => {
        const precondition = find(onNext('1.6.0-1', { latest: '1.5.0', next: '1.6.0-2' }))
        expect(precondition).toMatchObject({ status: 'warn' })
        expect(precondition?.details).toBe('a newer release candidate 1.6.0-2 is out, and this CLI is 1.6.0-1 (npm: latest 1.5.0, next 1.6.0-2)')
        expect(precondition?.remediation).toContain('npm install -D saasfoundryai-cli@next')
        expect(precondition?.remediation).toContain("the developer's decision")
      })

      it('is ok on the newest candidate', () => {
        expect(find(onNext('1.6.0-2', { latest: '1.5.0', next: '1.6.0-2' }))).toMatchObject({
          status: 'ok',
          details: 'CLI 1.6.0-2 is the newest of the next channel (npm: latest 1.5.0, next 1.6.0-2)'
        })
      })

      it('is ok when the registry holds no next tag', () => {
        expect(find(onNext('1.6.0-2', { latest: '1.5.0' }))).toMatchObject({ status: 'ok', details: expect.stringContaining('next none') })
      })
    })

    describe('on the latest channel', () => {
      it('reports a newer public release as ok, with the command in the details', () => {
        const precondition = find(onLatest('1.5.0', { latest: '1.6.0', next: '1.7.0-1' }))
        expect(precondition).toMatchObject({ status: 'ok' })
        expect(precondition?.details).toContain('a newer public release 1.6.0 is available')
        expect(precondition?.details).toContain('npm install -D saasfoundryai-cli@latest')
        expect(precondition?.remediation).toBeUndefined()
      })

      it('is ok on the newest public release, and says nothing of a candidate', () => {
        const precondition = find(onLatest('1.6.0', { latest: '1.6.0', next: '1.7.0-1' }))
        expect(precondition).toMatchObject({ status: 'ok', details: 'CLI 1.6.0 is the newest of the latest channel (npm: latest 1.6.0, next 1.7.0-1)' })
        expect(precondition?.details).not.toContain('candidate')
      })
    })
  })

  describe('cliBuild', () => {
    const find = (report: StatusReport) => evaluatePreconditions(report).find((p) => p.name === 'cliBuild')
    const sourceCli = (build?: NonNullable<StatusCli['build']>): StatusCli => ({ version: '1.1.0', channel: { channel: 'package' }, sourceRepository: true, ...(build ? { build } : {}) })
    const BUILT = Date.parse('2026-11-05T10:00:00Z')

    it('is left out of a project that is not the CLI repository, and when no CLI is reported', () => {
      expect(find(makeReport({ cli: packageCli('1.1.0') }))).toBeUndefined()
      expect(find(makeReport())).toBeUndefined()
    })

    it('warns, with the command that fixes it, when dist is missing', () => {
      const precondition = find(makeReport({ cli: sourceCli({ newestSourceMtimeMs: BUILT, newestSource: 'src/index.ts' }) }))
      expect(precondition).toMatchObject({ status: 'warn', remediation: 'Run `npm run build`.' })
      expect(precondition?.details).toContain('dist/index.js is missing')
    })

    it('warns when a source file is newer than the build, and names it', () => {
      const precondition = find(makeReport({ cli: sourceCli({ distMtimeMs: BUILT, newestSourceMtimeMs: BUILT + 1000, newestSource: 'src/status/collect.ts' }) }))
      expect(precondition).toMatchObject({ status: 'warn', remediation: 'Run `npm run build`.' })
      expect(precondition?.details).toContain('src/status/collect.ts changed 2026-11-05T10:00:01.000Z, after dist/index.js was built 2026-11-05T10:00:00.000Z')
    })

    it('is ok when the build is as new as the newest source, or when there is no source to compare', () => {
      expect(find(makeReport({ cli: sourceCli({ distMtimeMs: BUILT, newestSourceMtimeMs: BUILT, newestSource: 'src/index.ts' }) }))).toMatchObject({
        status: 'ok',
        details: 'dist/index.js built 2026-11-05T10:00:00.000Z'
      })
      expect(find(makeReport({ cli: sourceCli({ distMtimeMs: BUILT }) }))).toMatchObject({ status: 'ok' })
    })

    it('has nothing to say about a repository whose build was not looked at', () => {
      expect(find(makeReport({ cli: sourceCli() }))).toBeUndefined()
    })
  })
})
