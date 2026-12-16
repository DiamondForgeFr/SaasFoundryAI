import { readFileSync } from 'fs'
import { join } from 'path'
import Ajv from 'ajv'
import addFormats from 'ajv-formats'

import { CI_OVERFLOW_CONDITIONS, CI_OVERFLOW_GITHUB, CI_OVERFLOW_TARGET_MAX_LENGTH, CI_OVERFLOW_TARGET_PATTERN, readCiOverflow } from '../../../ci/overflow'
import { TICKET_DELIVERY_DECISIONS } from '../../../harness/delegation'
import { ROUTING_EFFORTS, ROUTING_PROVIDERS, TASK_KINDS, routingOverrideIssues } from '../../../harness/routing-grid'
import { SHELL_SHAPE_MODES } from '../../../harness/shell-guard-mode'
import { SCAN_CHOICES } from '../../../installers/dependency-security-choice'
import { LINE_LAND_MODES, LINE_SYNC_MODES, MILESTONE_BRANCH_PATTERN, STREAM_BRANCH_PATTERN, STREAM_NAME_PATTERN, readLineSettings } from '../../../lines/settings'
import { REPORT_FORMATS, harnessScanDeclaration } from '../../../security/scan-declaration'
import { SRS_EXEMPT_KINDS } from '../../../srs/ticket-gate'

// Regression guard for #286: the JSON Schema is the single source of truth
// for `.saasfoundry.json`. If a canonical shape from manifest-schema.md stops
// validating, scaffolded projects break — IDEs surface red squiggles where
// none should appear, and downstream skill scripts that trusted schema-pinned
// fields face values they don't expect.

const SCHEMA_PATH = join(__dirname, '../../../../schemas/saasfoundry-manifest.schema.json')
const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'))

const ajv = new Ajv({ allErrors: true, strict: false })
addFormats(ajv)
const validate = ajv.compile(schema)

const baseManifest = {
  $schema: 'https://raw.githubusercontent.com/DiamondForgeFr/SaasFoundryAI/master/schemas/saasfoundry-manifest.schema.json',
  version: '1.0.0-beta',
  generatedAt: '2026-04-25T00:00:00.000Z',
  structure: 'multirepo',
  projectName: 'demo'
}

describe('saasfoundry-manifest.schema.json — canonical shapes', () => {
  it('accepts a minimal manifest (only required fields)', () => {
    expect(validate({ version: '1.0.0', structure: 'cli', projectName: 'demo' })).toBe(true)
  })

  // The schema is `additionalProperties: false` on `modules`, so every new module has to be
  // declared there or a project carrying it stops validating — IDE squiggles on a file the CLI
  // itself wrote.
  it('accepts the versioned pwa module', () => {
    expect(validate({ ...baseManifest, modules: { pwa: { version: 1 } } })).toBe(true)
  })

  it('rejects a pwa module without its version', () => {
    expect(validate({ ...baseManifest, modules: { pwa: {} } })).toBe(false)
  })

  it('rejects an undeclared module key', () => {
    expect(validate({ ...baseManifest, modules: { notAModule: { version: 1 } } })).toBe(false)
  })

  // The manifest is `additionalProperties: false` at the top level, so the language
  // block has to be declared here or the CLI writes a file its own schema rejects.
  it('accepts the language block', () => {
    expect(validate({ ...baseManifest, language: { srs: 'en', tickets: 'en', codeComments: 'fr' } })).toBe(true)
  })

  it('accepts a partial language block — absent surfaces resolve to English at read time', () => {
    expect(validate({ ...baseManifest, language: { srs: 'fr' } })).toBe(true)
  })

  it('accepts a manifest with no language block at all — the shape every existing project is in', () => {
    expect(validate(baseManifest)).toBe(true)
  })

  it('rejects an undeclared language surface', () => {
    expect(validate({ ...baseManifest, language: { readme: 'fr' } })).toBe(false)
  })

  it('accepts the full canonical shape from manifest-schema.md', () => {
    const full = {
      ...baseManifest,
      modules: {
        email: { provider: 'mailersend', version: 1 },
        s3Setup: 'docker',
        dbSetup: 'credentials',
        includeAnalytics: true,
        advancedSkills: ['context7', 'notion']
      },
      skillsAccounts: { context7: 'demo-account' },
      fileHashes: { 'src/main.ts': 'abc123' },
      workflow: {
        tool: 'github-projects',
        template: 'SaaSFoundry AI',
        projectUrl: 'https://github.com/orgs/demo/projects/1',
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        requireCodeReview: true,
        branchNaming: {
          feature: 'feature/{N}-{description}',
          fix: 'fix/{N}-{description}',
          release: 'rc-{version}',
          milestone: 'milestone/{version}',
          stream: 'stream/{name}'
        },
        lines: {
          sync: 'rebase',
          land: 'merge',
          streams: [
            { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1', 'Skylode 2'] },
            { name: 'platform', label: 'Platform' }
          ]
        },
        commitFormat: { pattern: '<type>(#<ticket>): <description>', requireTicket: true, types: ['feat', 'fix'] },
        statuses: [
          { name: 'Backlog', color: 'GRAY' },
          { name: 'In progress', color: 'BLUE' }
        ],
        issueTypes: [{ name: 'sf-epic', description: 'Grouper', color: 'PURPLE' }, { name: 'sf-story', color: 'BLUE' }, { name: 'sf-task' }, { name: 'sf-issue', color: 'RED' }],
        validated: true,
        lastValidated: '2026-04-25T00:00:00.000Z'
      },
      aiRules: {
        alwaysCreateBranchFromWorking: true,
        alwaysCreateTicketBeforeCode: true,
        autoUpdateTicketStatus: false,
        requireHumanCheckOnPushedBranch: true
      },
      tools: {
        srs: {
          enabled: true,
          backend: 'notion',
          rootPage: { id: 'page-uuid', url: 'https://notion.so/x', name: 'My Epic' },
          scan: { exclude: ['scaffolds/', 'docs/'] }
        }
      }
    }
    expect(validate(full)).toBe(true)
  })

  it('accepts every structure enum value', () => {
    for (const structure of ['monorepo', 'multirepo', 'cli']) {
      expect(validate({ version: '1.0.0', structure, projectName: 'demo' })).toBe(true)
    }
  })

  it('accepts every workflow.tool enum value', () => {
    for (const tool of ['github-projects', 'jira', 'notion', 'linear', 'none']) {
      expect(validate({ ...baseManifest, workflow: { tool } })).toBe(true)
    }
  })

  it('accepts the tools-first selection registry (tracker/docs/design)', () => {
    const manifest = {
      ...baseManifest,
      tools: {
        srs: { enabled: true, backend: 'notion' },
        tracker: { name: 'github-projects' },
        docs: { name: 'notion', account: 'default' },
        design: [{ name: 'figma', account: 'work' }, { name: 'miro' }]
      }
    }
    expect(validate(manifest)).toBe(true)
  })

  it('still validates a manifest that omits the tools registry (backward compat)', () => {
    expect(validate({ ...baseManifest, tools: { srs: { enabled: false, backend: 'notion' } } })).toBe(true)
  })

  it('accepts the complete legacy-adoption provenance written by sf update', () => {
    expect(
      validate({
        ...baseManifest,
        adoption: {
          kind: 'legacy',
          sourcePackage: 'saasfoundry-cli',
          sourceVersion: '1.0.0-beta',
          sourceIntegrity: 'sha512-pinned',
          layout: 'multirepo',
          planFingerprint: 'a'.repeat(64),
          refreshPending: true
        }
      })
    ).toBe(true)
  })
})

describe('saasfoundry-manifest.schema.json — rejection cases', () => {
  it('rejects a manifest missing a required root field', () => {
    expect(validate({ version: '1.0.0', structure: 'cli' })).toBe(false)
  })

  it('rejects an unknown structure value', () => {
    expect(validate({ version: '1.0.0', structure: 'desktop', projectName: 'demo' })).toBe(false)
  })

  it('rejects an unknown workflow.tool value', () => {
    expect(validate({ ...baseManifest, workflow: { tool: 'azure-devops' } })).toBe(false)
  })

  it('rejects an unknown workflow.statuses[].color value', () => {
    expect(validate({ ...baseManifest, workflow: { tool: 'github-projects', statuses: [{ name: 'Done', color: 'NEON' }] } })).toBe(false)
  })

  it('rejects an unknown workflow.issueTypes[].color value', () => {
    expect(validate({ ...baseManifest, workflow: { tool: 'github-projects', issueTypes: [{ name: 'sf-epic', color: 'NEON' }] } })).toBe(false)
  })

  it('rejects a workflow.issueTypes[] entry missing the required name field', () => {
    expect(validate({ ...baseManifest, workflow: { tool: 'github-projects', issueTypes: [{ color: 'PURPLE' }] } })).toBe(false)
  })

  it('rejects a non-string tools.srs.backend (schema pins const "notion")', () => {
    // Guards the rationale for #291 — the bash script no longer needs a runtime
    // type check because non-string backend values are rejected at this layer.
    expect(validate({ ...baseManifest, tools: { srs: { enabled: true, backend: 42 } } })).toBe(false)
    expect(validate({ ...baseManifest, tools: { srs: { enabled: true, backend: 'jira' } } })).toBe(false)
  })

  it('rejects a typo in a top-level field (additionalProperties: false)', () => {
    expect(validate({ ...baseManifest, structuer: 'cli' })).toBe(false)
  })

  it('rejects a tools.tracker selection missing the required name field', () => {
    expect(validate({ ...baseManifest, tools: { tracker: { account: 'default' } } })).toBe(false)
  })

  it('rejects an unknown property on a tool selection (additionalProperties: false)', () => {
    expect(validate({ ...baseManifest, tools: { docs: { name: 'notion', connection: 'ok' } } })).toBe(false)
  })

  it('rejects tools.design when it is not an array of selections', () => {
    expect(validate({ ...baseManifest, tools: { design: { name: 'figma' } } })).toBe(false)
  })

  it.each([
    ['unknown kind', { kind: 'imported' }],
    ['unknown layout', { layout: 'desktop' }],
    ['invalid fingerprint', { planFingerprint: 'not-a-sha256' }],
    ['additional property', { trusted: true }]
  ])('rejects legacy-adoption provenance with %s', (_label, invalid) => {
    const adoption = {
      kind: 'legacy',
      sourcePackage: 'saasfoundry-cli',
      sourceVersion: '1.0.0-beta',
      sourceIntegrity: 'sha512-pinned',
      layout: 'multirepo',
      planFingerprint: 'a'.repeat(64),
      ...invalid
    }
    expect(validate({ ...baseManifest, adoption })).toBe(false)
  })
})

describe('shared harness agent inventory', () => {
  it('accepts legacy and additive agent configurations', () => {
    for (const harness of [{ version: 1 }, { version: 1, agents: ['claude-code', 'codex', 'kimi'] }]) {
      expect(validate({ ...baseManifest, modules: { harness } })).toBe(true)
    }
  })

  it('rejects empty, duplicated, and unsupported agent inventories', () => {
    for (const agents of [[], ['codex', 'codex'], ['gpt']]) {
      expect(validate({ ...baseManifest, modules: { harness: { version: 1, agents } } })).toBe(false)
    }
  })
})

describe('saasfoundry-manifest.schema.json — harness routing overrides (#930)', () => {
  const harness = (routing: unknown) => ({ ...baseManifest, modules: { harness: { version: 4, agents: ['claude-code', 'codex'], routing } } })

  it('accepts a kind override and a tier override', () => {
    expect(validate(harness({ kinds: { 'scoped-edit': { tier: 'build' } }, tiers: { docs: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'low' } } } }))).toBe(true)
  })

  it.each([
    ['an unknown task kind', { kinds: { deploy: { tier: 'light' } } }],
    ['an unknown key', { budget: 5 }],
    ['an unknown effort', { tiers: { light: { codex: { model: 'gpt-6-luna', effort: 'turbo' } } } }],
    ['an unrouted agent', { tiers: { light: { 'gemini-cli': { model: 'x', effort: 'low' } } } }],
    ['an empty tier', { tiers: { light: {} } }],
    ['a tier name the grid cannot hold', { tiers: { Light: { codex: { model: 'gpt-6-luna', effort: 'low' } } } }]
  ])('rejects %s', (_, routing) => {
    expect(validate(harness(routing))).toBe(false)
  })

  it('names exactly the grid task kinds, routed agents and efforts', () => {
    const routing = schema.properties.modules.properties.harness.properties.routing
    expect(Object.keys(routing.properties.kinds.properties)).toEqual([...TASK_KINDS])
    expect(Object.keys(routing.properties.tiers.additionalProperties.properties)).toEqual([...ROUTING_PROVIDERS])
    expect(schema.definitions.routingCandidate.properties.effort.enum).toEqual([...ROUTING_EFFORTS])
  })
})

// An optional block of the routing overrides (#1035): every setting has a shipped default, so a manifest
// written before it exists keeps validating and ships without a manifest migration.
describe('saasfoundry-manifest.schema.json — routing adjustment settings (#1035)', () => {
  const harness = (adjust: unknown) => ({ ...baseManifest, modules: { harness: { version: 4, agents: ['claude-code'], routing: { adjust } } } })
  const PRICE = { input: '0.30', output: '1.20' }

  it.each([
    ['an empty block, the defaults', {}],
    [
      'every setting',
      {
        enabled: true,
        window: 30,
        escalate: { failures: 4, of: 12 },
        deescalate: { successes: 10, failures: 0 },
        trialShare: 0.2,
        trialCooldownDays: 7,
        costBand: 0.05,
        maxDurationMs: 600000,
        prices: { 'gpt-6.1-sol': PRICE }
      }
    ],
    ['a price with its cache rates', { prices: { 'gpt-6.1-sol': { ...PRICE, cacheRead: '0.03', cacheWrite: '0.375' } } }],
    ['the adjustment switched off', { enabled: false }]
  ])('accepts %s', (_, adjust) => {
    expect(validate(harness(adjust))).toBe(true)
    expect(routingOverrideIssues({ adjust })).toEqual([])
  })

  it.each([
    ['an unknown setting', { budget: 5 }],
    ['a window that is not a count', { window: 'many' }],
    ['a window below the minimum', { window: 2 }],
    ['an escalation without its window', { escalate: { failures: 3 } }],
    ['a trial share above half the runs', { trialShare: 0.9 }],
    ['a cost band below zero', { costBand: -0.1 }],
    ['a duration ceiling under a second', { maxDurationMs: 10 }],
    ['a price without its output rate', { prices: { 'gpt-6.1-sol': { input: '0.30' } } }],
    ['a price that is not a decimal string', { prices: { 'gpt-6.1-sol': { input: 0.3, output: '1.20' } } }],
    ['a price with an unknown rate', { prices: { 'gpt-6.1-sol': { ...PRICE, discount: '0.5' } } }]
  ])('rejects %s, in the schema and in the validation the commands run', (_, adjust) => {
    expect(validate(harness(adjust))).toBe(false)
    expect(routingOverrideIssues({ adjust }).length).toBeGreaterThan(0)
  })

  it('rejects an escalation that asks for more failures than runs, which only the validation can see', () => {
    expect(routingOverrideIssues({ adjust: { escalate: { failures: 6, of: 5 } } }).join('\n')).toContain('cannot exceed escalate.of')
    expect(routingOverrideIssues({ adjust: { window: 5, escalate: { failures: 3, of: 10 } } }).join('\n')).toContain('cannot exceed the window')
  })
})

// An optional field of the harness block: a manifest written before it exists keeps validating, so
// it ships without a manifest migration (migration-framework.md, "When NOT to add a migration").
describe('saasfoundry-manifest.schema.json — ticket delivery delegation consent (#1026)', () => {
  const harness = (delegation: unknown) => ({ ...baseManifest, modules: { harness: { version: 4, agents: ['claude-code'], delegation } } })

  it('accepts a manifest that never recorded a decision — the shape every existing project is in', () => {
    expect(validate({ ...baseManifest, modules: { harness: { version: 4, agents: ['claude-code'] } } })).toBe(true)
  })

  it.each(TICKET_DELIVERY_DECISIONS)('accepts the %s decision', (ticketDelivery) => {
    expect(validate(harness({ ticketDelivery, decidedAt: '2026-10-19T10:00:00.000Z' }))).toBe(true)
  })

  it.each([
    ['an unknown decision', { ticketDelivery: 'maybe', decidedAt: '2026-10-19T10:00:00.000Z' }],
    ['the command verb instead of the decision', { ticketDelivery: 'allow', decidedAt: '2026-10-19T10:00:00.000Z' }],
    ['a decision without its date', { ticketDelivery: 'allowed' }],
    ['a date that is not a date-time', { ticketDelivery: 'allowed', decidedAt: 'yesterday' }],
    ['an unknown key', { ticketDelivery: 'allowed', decidedAt: '2026-10-19T10:00:00.000Z', scope: 'local' }],
    ['a bare string', 'allowed']
  ])('rejects %s', (_, delegation) => {
    expect(validate(harness(delegation))).toBe(false)
  })

  it('names exactly the decisions the command records', () => {
    const delegation = schema.properties.modules.properties.harness.properties.delegation
    expect(delegation.properties.ticketDelivery.enum).toEqual([...TICKET_DELIVERY_DECISIONS])
    expect(delegation.required).toEqual(['ticketDelivery', 'decidedAt'])
  })
})

// An optional block of the harness block, with "refuse" as its absence (#1251): no manifest version bump and no
// numbered migration (migration-framework.md, "When NOT to add a migration").
describe('saasfoundry-manifest.schema.json — the guard hook shell shape mode (#1251)', () => {
  const harness = (guard: unknown) => ({ ...baseManifest, modules: { harness: { version: 5, agents: ['claude-code'], guard } } })

  it('accepts a manifest that records no guard block — the shape every existing project is in', () => {
    expect(validate({ ...baseManifest, modules: { harness: { version: 5, agents: ['claude-code'] } } })).toBe(true)
    expect(validate(harness({}))).toBe(true)
  })

  it.each(SHELL_SHAPE_MODES)('accepts the %s mode', (shellShape) => {
    expect(validate(harness({ shellShape }))).toBe(true)
  })

  it('accepts a key a later release adds to the block', () => {
    expect(validate(harness({ shellShape: 'warn', allow: ['x'] }))).toBe(true)
  })

  it.each([
    ['an unknown mode', { shellShape: 'allow' }],
    ['the command name instead of the mode', { shellShape: 'shell-guard' }],
    ['a boolean', { shellShape: false }],
    ['a bare string', 'refuse']
  ])('rejects %s', (_, guard) => {
    expect(validate(harness(guard))).toBe(false)
  })

  it('names exactly the modes the command records', () => {
    expect(schema.properties.modules.properties.harness.properties.guard.properties.shellShape.enum).toEqual([...SHELL_SHAPE_MODES])
  })

  it('does not bump the manifest version or add a migration: the harness block stays version-agnostic', () => {
    expect(schema.properties.modules.properties.harness.required).toEqual(['version'])
    expect(schema.properties.modules.properties.harness.properties.version.minimum).toBe(0)
  })
})

describe('saasfoundry-manifest.schema.json — the SRS ticket gate (#1380)', () => {
  const srs = (ticketGate?: unknown) => ({ ...baseManifest, tools: { srs: { enabled: true, backend: 'notion', ...(ticketGate === undefined ? {} : { ticketGate }) } } })

  it('accepts an SRS block that records no gate — the shape every existing project is in', () => {
    expect(validate(srs())).toBe(true)
  })

  it.each([[[]], [['bug']], [['bug', 'internal-task', 'task']]])('accepts the exempt list %j', (exempt) => {
    expect(validate(srs({ exempt }))).toBe(true)
  })

  it.each([
    ['a story', { exempt: ['story'] }],
    ['an epic', { exempt: ['epic'] }],
    ['a repeated kind', { exempt: ['bug', 'bug'] }],
    ['a bare string', { exempt: 'bug' }]
  ])('rejects %s', (_, ticketGate) => {
    expect(validate(srs(ticketGate))).toBe(false)
  })

  it('names exactly the kinds the command records', () => {
    expect(schema.definitions.srsToolConfig.properties.ticketGate.properties.exempt.items.enum).toEqual([...SRS_EXEMPT_KINDS])
  })
})

describe('saasfoundry-manifest.schema.json — the declared dependency scan (#1386)', () => {
  const withScan = (scan: unknown) => ({ ...baseManifest, security: { scan } })

  it('accepts a manifest that declares no scan — the shape every existing project is in, so no migration', () => {
    expect(validate(baseManifest)).toBe(true)
    expect(validate({ ...baseManifest, security: {} })).toBe(true)
  })

  it('accepts the declaration the harness makes', () => {
    expect(validate(withScan(harnessScanDeclaration()))).toBe(true)
  })

  it.each([
    ['checks alone', { checks: ['Dependency security'] }],
    ['a report with an artifact alone', { checks: ['Scan'], report: { artifact: 'scan-*' } }],
    ['dependency files', { checks: ['Scan'], dependencyfiles: ['security/*.json'] }]
  ])('accepts %s', (_, scan) => {
    expect(validate(withScan(scan))).toBe(true)
  })

  it.each([
    ['no checks', {}],
    ['an empty list of checks', { checks: [] }],
    ['a blank check', { checks: ['  '] }],
    ['checks that are not a list', { checks: 'Scan' }],
    ['a report without an artifact', { checks: ['Scan'], report: { file: 'report.json' } }],
    ['a blank artifact', { checks: ['Scan'], report: { artifact: ' ' } }],
    ['an unknown report format', { checks: ['Scan'], report: { artifact: 'a', format: 'sarif' } }],
    ['an unknown key of the report', { checks: ['Scan'], report: { artifact: 'a', path: 'x' } }],
    ['a blank dependency file', { checks: ['Scan'], dependencyfiles: [''] }],
    ['an unknown key of the scan', { checks: ['Scan'], jobs: [] }]
  ])('rejects %s', (_, scan) => {
    expect(validate(withScan(scan))).toBe(false)
  })

  it('rejects a key beside scan and choice', () => {
    expect(validate({ ...baseManifest, security: { scan: harnessScanDeclaration(), mode: 'keep' } })).toBe(false)
  })

  it('names exactly the report formats MoltenTerm reads and the command checks', () => {
    expect(schema.definitions.dependencyScanDeclaration.properties.report.properties.format.enum).toEqual([...REPORT_FORMATS])
  })
})

describe('saasfoundry-manifest.schema.json — the recorded scan choice (#1387)', () => {
  const withChoice = (choice: unknown, scan?: unknown) => ({ ...baseManifest, security: { ...(scan ? { scan } : {}), choice } })
  const AT = '2026-12-08T09:00:00.000Z'

  it.each([['harness'], ['project']])('accepts a developer who chose %s, with or without a declared scan', (which) => {
    expect(validate(withChoice({ scan: which, decidedAt: AT }))).toBe(true)
    expect(validate(withChoice({ scan: which, decidedAt: AT }, harnessScanDeclaration()))).toBe(true)
  })

  it('stays optional, so no manifest needs a migration: a security block with no choice still validates', () => {
    expect(validate({ ...baseManifest, security: { scan: harnessScanDeclaration() } })).toBe(true)
  })

  it.each([
    ['a choice with no answer', { decidedAt: AT }],
    ['a choice with no date', { scan: 'harness' }],
    ['an unknown answer', { scan: 'both', decidedAt: AT }],
    ['a date that is not one', { scan: 'project', decidedAt: 'yesterday' }],
    ['an unknown key', { scan: 'project', decidedAt: AT, reason: 'we like ours' }],
    ['a choice that is a bare string', 'keep']
  ])('rejects %s', (_, choice) => {
    expect(validate(withChoice(choice))).toBe(false)
  })

  it('names exactly the two answers the command records', () => {
    expect(schema.definitions.dependencyScanChoice.properties.scan.enum).toEqual([...SCAN_CHOICES])
  })
})

// The line settings are optional keys with a default as their absence (#1432, FR-LINES-001): no manifest version bump
// and no numbered migration (migration-framework.md, "When NOT to add a migration").
describe('saasfoundry-manifest.schema.json — the line settings (#1432)', () => {
  const workflow = (extra: Record<string, unknown>) => ({ ...baseManifest, workflow: { tool: 'github-projects', ...extra } })
  const withLines = (lines: unknown) => workflow({ lines })
  const withNaming = (branchNaming: unknown) => workflow({ branchNaming })

  // AC-1
  describe('what it accepts', () => {
    it('accepts a manifest that records none of the keys — the shape every existing project is in, so no migration', () => {
      expect(validate(workflow({}))).toBe(true)
      expect(validate(withLines({}))).toBe(true)
      expect(validate(withNaming({ feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }))).toBe(true)
    })

    it.each(LINE_SYNC_MODES)('accepts the %s sync', (sync) => {
      expect(validate(withLines({ sync }))).toBe(true)
    })

    it.each(LINE_LAND_MODES)('accepts the %s land', (land) => {
      expect(validate(withLines({ land }))).toBe(true)
    })

    it('accepts streams with a name and a label, and with or without milestones', () => {
      expect(
        validate(
          withLines({
            streams: [
              { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1', 'v1.6.0'] },
              { name: 'platform-2', label: 'Platform' },
              { name: 'empty', label: 'Empty', milestones: [] }
            ]
          })
        )
      ).toBe(true)
      expect(validate(withLines({ streams: [] }))).toBe(true)
    })

    it.each([
      ['milestone', 'milestone/{version}'],
      ['milestone', 'ms-{version}'],
      ['milestone', '{version}'],
      ['stream', 'stream/{name}'],
      ['stream', 'line/{name}/head']
    ])('accepts the %s branch pattern %s', (key, pattern) => {
      expect(validate(withNaming({ [key]: pattern }))).toBe(true)
    })
  })

  // AC-1
  describe('what it refuses', () => {
    it.each([
      ['an unknown sync', { sync: 'squash' }],
      ['a sync with another case', { sync: 'Rebase' }],
      ['an unknown land', { land: 'fast-forward' }],
      ['a land that is a list', { land: ['merge'] }],
      ['a sync that is a boolean', { sync: true }],
      ['an unknown key of lines', { cadence: 'weekly' }],
      ['the workflow.streams proposal of #1327, under lines', { stream: [] }],
      ['streams that are not a list', { streams: { name: 'a', label: 'A' } }],
      ['a stream without a label', { streams: [{ name: 'a' }] }],
      ['a stream without a name', { streams: [{ label: 'A' }] }],
      ['a blank label', { streams: [{ name: 'a', label: '  ' }] }],
      ['an unknown key of a stream', { streams: [{ name: 'a', label: 'A', owner: 'someone' }] }],
      ['milestones that are a string', { streams: [{ name: 'a', label: 'A', milestones: 'Skylode 1' }] }],
      ['a blank milestone title', { streams: [{ name: 'a', label: 'A', milestones: [' '] }] }],
      ['a repeated milestone title', { streams: [{ name: 'a', label: 'A', milestones: ['Skylode 1', 'Skylode 1'] }] }],
      ['a stream that is a bare string', { streams: ['skylode'] }],
      ['lines that are a bare string', 'rebase']
    ])('refuses %s', (_, lines) => {
      expect(validate(withLines(lines))).toBe(false)
    })

    it.each(['Skylode', 'sky lode', 'sky/lode', 'sky--lode', '-sky', 'sky-', '.sky', 'sky..lode', '', 'é'])('refuses the stream name %p', (name) => {
      expect(validate(withLines({ streams: [{ name, label: 'S' }] }))).toBe(false)
    })

    it.each([
      ['milestone', 'milestone/version'],
      ['milestone', 'milestone/{version}/{version}'],
      ['milestone', 'milestone/{name}'],
      ['milestone', 'milestone/{version}-{N}'],
      ['milestone', 'milestone/ {version}'],
      ['milestone', 'milestone/{version'],
      ['milestone', ''],
      ['milestone', 7],
      ['stream', 'stream/name'],
      ['stream', 'stream/{name}-{name}'],
      ['stream', 'stream/{version}'],
      ['stream', 'stream/{name}/{description}']
    ])('refuses the %s branch pattern %p', (key, pattern) => {
      expect(validate(withNaming({ [key]: pattern }))).toBe(false)
    })

    it('still refuses an unknown branch kind: branchNaming keeps additionalProperties false', () => {
      expect(validate(withNaming({ line: 'line/{version}' }))).toBe(false)
    })
  })

  describe('the schema and the reader say the same thing', () => {
    it('names exactly the values the reader accepts', () => {
      const lines = schema.definitions.workflowConfig.properties.lines.properties
      expect(lines.sync.enum).toEqual([...LINE_SYNC_MODES])
      expect(lines.land.enum).toEqual([...LINE_LAND_MODES])
    })

    it('holds the same patterns as the reader', () => {
      const naming = schema.definitions.workflowConfig.properties.branchNaming.properties
      expect(new RegExp(naming.milestone.pattern).source).toBe(MILESTONE_BRANCH_PATTERN.source)
      expect(new RegExp(naming.stream.pattern).source).toBe(STREAM_BRANCH_PATTERN.source)
      expect(new RegExp(schema.definitions.lineStream.properties.name.pattern).source).toBe(STREAM_NAME_PATTERN.source)
    })

    // A hand-edited manifest is read without the schema (the CLI does not run it): whatever the schema refuses, the
    // reader reports, and whatever the schema accepts, the reader reads without a word.
    it.each([
      ['no key', workflow({})],
      ['every key', workflow({ branchNaming: { milestone: 'm/{version}', stream: 's/{name}' }, lines: { sync: 'merge', land: 'rebase', streams: [{ name: 'a', label: 'A', milestones: ['One'] }] } })],
      ['an unknown sync', withLines({ sync: 'squash' })],
      ['an unknown land', withLines({ land: 'Merge' })],
      ['a stream without a label', withLines({ streams: [{ name: 'a' }] })],
      ['a stream with a blank label', withLines({ streams: [{ name: 'a', label: ' ' }] })],
      ['a stream name with a capital', withLines({ streams: [{ name: 'Sky', label: 'S' }] })],
      ['milestones that are a string', withLines({ streams: [{ name: 'a', label: 'A', milestones: 'One' }] })],
      ['a blank milestone', withLines({ streams: [{ name: 'a', label: 'A', milestones: [' '] }] })],
      ['streams that are not a list', withLines({ streams: 'a' })],
      ['a milestone pattern with no placeholder', withNaming({ milestone: 'milestone/x' })],
      ['a stream pattern with two placeholders', withNaming({ stream: '{name}/{name}' })]
    ])('agrees on %s', (_, manifest) => {
      expect(readLineSettings(manifest).issues.length === 0).toBe(validate(manifest))
    })
  })
})

// `ci.overflow` is an optional key with "nothing overflows" as its absence (#1456, FR-CIP-001): no manifest version bump and no
// numbered migration (migration-framework.md, "When NOT to add a migration").
describe('saasfoundry-manifest.schema.json — where the CI jobs may overflow (#1456)', () => {
  const withCi = (ci: unknown) => ({ ...baseManifest, ci })
  const withOverflow = (overflow: unknown) => withCi({ overflow })

  describe('what it accepts', () => {
    it('accepts a manifest that declares no ci block — the shape every existing project is in, so no migration', () => {
      expect(validate(baseManifest)).toBe(true)
      expect(validate(withCi({}))).toBe(true)
    })

    it.each(CI_OVERFLOW_CONDITIONS)('accepts github when %s', (when) => {
      expect(validate(withOverflow({ to: CI_OVERFLOW_GITHUB, when }))).toBe(true)
    })

    // the shape of a machine label is held already: ci.resources (#1415) declares the machines, and the CLI refuses a label
    // until it does (see "the schema and the reader" below)
    it.each(['mac-mini', 'runner_2', 'build.box', 'A1', 'box.10', '10.box', 'a'.repeat(32)])('holds the shape of the machine label %s', (to) => {
      expect(validate(withOverflow({ to, when: 'loaded' }))).toBe(true)
    })
  })

  describe('what it refuses', () => {
    it.each([
      ['an overflow without its target', { when: 'loaded' }],
      ['an overflow without its condition', { to: 'github' }],
      ['an empty overflow', {}],
      ['a condition that is none', { to: 'github', when: 'always' }],
      ['a condition with another case', { to: 'github', when: 'Loaded' }],
      ['a condition that is a boolean', { to: 'github', when: true }],
      ['a target that is a number', { to: 7, when: 'loaded' }],
      ['an empty target', { to: '', when: 'loaded' }],
      ['a target with a space', { to: 'mac mini', when: 'loaded' }],
      ['a target with a slash', { to: 'org/runner', when: 'loaded' }],
      ['a target with a doubled separator', { to: 'mac--mini', when: 'loaded' }],
      ['a target that starts with a separator', { to: '-mac', when: 'loaded' }],
      ['a target with a control character', { to: 'mac\nmini', when: 'loaded' }],
      ['a target that is an IPv4 address', { to: '192.168.1.20', when: 'loaded' }],
      ['a target that is only digits', { to: '12345', when: 'loaded' }],
      ['a target of 33 characters', { to: 'a'.repeat(33), when: 'loaded' }],
      ['an unknown key of the overflow', { to: 'github', when: 'loaded', limit: 3 }],
      ['an overflow that is a bare string', 'github'],
      ['an overflow that is a list', [{ to: 'github', when: 'loaded' }]]
    ])('refuses %s', (_, overflow) => {
      expect(validate(withOverflow(overflow))).toBe(false)
    })

    it('refuses an unknown key of ci: ci.resources and the rest come with their own Story (#1415)', () => {
      expect(validate(withCi({ resources: [] }))).toBe(false)
      expect(validate(withCi({ overflow: { to: 'github', when: 'loaded' }, placement: 'x' }))).toBe(false)
    })

    it('refuses a ci block that is a bare string, and a ci key beside the others misspelt', () => {
      expect(validate(withCi('github'))).toBe(false)
      expect(validate({ ...baseManifest, cI: {} })).toBe(false)
    })
  })

  describe('the schema and the reader', () => {
    it('hold the same condition and the same target shape', () => {
      const overflow = schema.definitions.ciOverflow.properties
      expect(overflow.when.enum).toEqual([...CI_OVERFLOW_CONDITIONS])
      expect(new RegExp(overflow.to.pattern).source).toBe(CI_OVERFLOW_TARGET_PATTERN.source)
      expect(overflow.to.maxLength).toBe(CI_OVERFLOW_TARGET_MAX_LENGTH)
      expect(schema.definitions.ciOverflow.required).toEqual(['to', 'when'])
      expect(schema.definitions.ciOverflow.additionalProperties).toBe(false)
      expect(schema.definitions.ciConfig.additionalProperties).toBe(false)
      expect(Object.keys(schema.definitions.ciConfig.properties)).toEqual(['overflow'])
    })

    // A hand-edited manifest is read without the schema (the CLI does not run it): whatever the schema refuses, the reader
    // reports, and whatever the schema accepts, the reader reads without a word.
    it.each([
      ['no key', baseManifest],
      ['an empty ci block', withCi({})],
      ['github when loaded', withOverflow({ to: 'github', when: 'loaded' })],
      ['no target', withOverflow({ when: 'loaded' })],
      ['no condition', withOverflow({ to: 'github' })],
      ['an unknown condition', withOverflow({ to: 'github', when: 'always' })],
      ['a condition with another case', withOverflow({ to: 'github', when: 'Loaded' })],
      ['a target that is a number', withOverflow({ to: 7, when: 'loaded' })],
      ['a target with a space', withOverflow({ to: 'git hub', when: 'loaded' })],
      ['a target that is an address', withOverflow({ to: '10.0.0.1', when: 'loaded' })],
      ['a target of 33 characters', withOverflow({ to: 'a'.repeat(33), when: 'loaded' })],
      ['an empty target', withOverflow({ to: '', when: 'loaded' })],
      ['an overflow that is a string', withOverflow('github')],
      ['an overflow that is a list', withOverflow([])],
      ['a ci block that is a string', withCi('github')]
    ])('agree on %s', (_, manifest) => {
      expect(readCiOverflow(manifest).issues.length === 0).toBe(validate(manifest))
    })

    // The two differences are deliberate, and each is the reader being the stricter or the more lenient one on purpose.
    // "GitHub" is the other face of the same difference: it has the shape of a label, and the reader says which value it meant
    it.each(['mac-mini', 'GitHub'])('differ on %s: the schema holds its shape, the reader refuses it until ci.resources declares machines', (to) => {
      const manifest = withOverflow({ to, when: 'loaded' })
      expect(validate(manifest)).toBe(true)
      const reading = readCiOverflow(manifest)
      expect(reading.overflow).toBeNull()
      expect(reading.issues).toHaveLength(1)
    })

    it('differ on a key a later release adds: the reader ignores it, the schema refuses it', () => {
      const manifest = withCi({ overflow: { to: 'github', when: 'loaded', limit: 3 }, resources: [] })
      expect(validate(manifest)).toBe(false)
      expect(readCiOverflow(manifest)).toEqual({ overflow: { to: 'github', when: 'loaded' }, issues: [] })
    })
  })
})
