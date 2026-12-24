import { readFileSync } from 'fs'
import { join } from 'path'
import Ajv from 'ajv'
import addFormats from 'ajv-formats'

import { CI_NEEDS_KEYS } from '../../../ci/needs'
import { CI_OVERFLOW_CONDITIONS, CI_OVERFLOW_GITHUB, CI_OVERFLOW_KEYS, CI_OVERFLOW_TARGET_MAX_LENGTH, CI_OVERFLOW_TARGET_PATTERN } from '../../../ci/overflow'
import { CI_KEYS, CI_KINDS, CI_POLICY_KEYS, CI_POLICY_MODES, defaultCiBlock, readCiPlacement } from '../../../ci/placement'
import {
  CI_ARCHES,
  CI_COMMITMENT_KEYS,
  CI_DAYS,
  CI_GITHUB_KEYS,
  CI_GITHUB_PLANS,
  CI_LOCAL_KEYS,
  CI_MACHINE_KEYS,
  CI_MACHINE_LABEL_MAX_LENGTH,
  CI_MACHINE_LABEL_PATTERN,
  CI_MACHINE_VIAS,
  CI_MAX_LOAD_PER_CORE_LIMIT,
  CI_MAX_RESPONSE_MS_MAX,
  CI_MAX_RESPONSE_MS_MIN,
  CI_PLATFORMS,
  CI_PROTECT_KEYS,
  CI_RESERVED_RESOURCE_IDS,
  CI_RESOURCES_KEYS,
  CI_TIMEZONE_MAX_LENGTH,
  CI_TIMEZONE_PATTERN,
  CI_WHEN_BUSY,
  CI_WHEN_BUSY_DEFAULT,
  CI_WINDOW_KEYS,
  CI_WINDOW_TIME_PATTERN
} from '../../../ci/resources'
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

// `ci` is optional and so is each key of it (#1456, #1415): a manifest without it behaves as before, whatever its version. Migration 005 records
// the default placement so that the developer sees it, and the readers still accept its absence. `ci.needs` and `ci.resources.github.trusted`
// (#1416) are optional and additive too: they ship without a migration.
describe('saasfoundry-manifest.schema.json — the CI resources, the placement and the overflow (#1415, #1456)', () => {
  const withCi = (ci: unknown) => ({ ...baseManifest, ci })
  const withOverflow = (overflow: unknown) => withCi({ overflow })
  const withNeeds = (needs: unknown) => withCi({ needs })
  const withResources = (resources: unknown) => withCi({ resources })
  const withPolicy = (policy: unknown) => withCi({ policy })
  const withPlacement = (placement: unknown) => withCi({ placement })
  const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', trusted: true, ...extra })
  const withMachine = (extra: Record<string, unknown> = {}) => withResources({ machines: [machine(extra)] })
  const withCommitment = (commitment: unknown) => withMachine({ commitment })

  describe('what it accepts', () => {
    it('accepts a manifest that declares no ci block — the shape every existing project is in', () => {
      expect(validate(baseManifest)).toBe(true)
      expect(validate(withCi({}))).toBe(true)
    })

    it('accepts the default block that migration 005, sf new and legacy adoption record', () => {
      expect(validate(withCi(defaultCiBlock()))).toBe(true)
    })

    it('accepts every key at once: a lent machine with its commitment, a policy on it, a placement, and an overflow to it', () => {
      expect(
        validate(
          withCi({
            resources: {
              github: { plan: 'free', trusted: false },
              local: {},
              machines: [
                machine({
                  arch: 'arm64',
                  commitment: {
                    maxCores: 4,
                    maxMemoryGb: 8,
                    maxDiskGb: 40,
                    windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }],
                    timezone: 'Europe/Paris',
                    lowPriority: true,
                    maxLoadPerCore: 0.7,
                    protect: [{ label: 'blog', maxResponseMs: 800 }]
                  }
                })
              ]
            },
            needs: { release: { secrets: true, platform: 'macos', arch: 'arm64' } },
            policy: { mode: 'fixed', resource: 'mac-mini' },
            placement: { agentTests: 'mac-mini', prReady: 'local', nightly: 'mac-mini', release: 'github' },
            overflow: { to: 'mac-mini', when: 'loaded' }
          })
        )
      ).toBe(true)
    })

    it.each(CI_OVERFLOW_CONDITIONS)('accepts github when %s', (when) => {
      expect(validate(withOverflow({ to: CI_OVERFLOW_GITHUB, when }))).toBe(true)
    })

    // the shape of a machine label is held here, and that a machine is declared is the reader's (see "the schema and the reader" below)
    it.each(['mac-mini', 'runner_2', 'A1', 'box10', 'x', '10-0-0-1', 'a'.repeat(32)])('holds the shape of the label %s, as a machine, a target, a policy resource and a placement', (label) => {
      expect(validate(withMachine({ label }))).toBe(true)
      expect(validate(withOverflow({ to: label, when: 'loaded' }))).toBe(true)
      expect(validate(withPolicy({ mode: 'fixed', resource: label }))).toBe(true)
      expect(validate(withPlacement({ prReady: label }))).toBe(true)
    })

    it.each(['free', 'pro', 'team', 'enterprise'])('accepts the GitHub plan %s, and a GitHub with none', (plan) => {
      expect(validate(withResources({ github: { plan } }))).toBe(true)
      expect(validate(withResources({ github: {} }))).toBe(true)
    })

    it.each([true, false])('accepts GitHub as a place for the secrets of the jobs, or not (trusted %s)', (trusted) => {
      expect(validate(withResources({ github: { trusted } }))).toBe(true)
      expect(validate(withResources({ github: { plan: 'pro', trusted } }))).toBe(true)
    })

    it.each([
      ['no need', {}],
      ['a kind that needs nothing yet', { release: {} }],
      ['secrets', { release: { secrets: true } }],
      ['no secrets, said so', { nightly: { secrets: false } }],
      ['a platform', { agentTests: { platform: 'windows' } }],
      ['a platform and an architecture', { prReady: { platform: 'macos', arch: 'arm64' } }],
      ['an architecture alone', { release: { arch: 'x64' } }],
      ['every kind', Object.fromEntries(CI_KINDS.map((kind) => [kind, { secrets: true, platform: 'linux', arch: 'x64' }]))]
    ])('accepts a needs block with %s', (_, needs) => {
      expect(validate(withNeeds(needs))).toBe(true)
    })

    it.each(['linux', 'macos', 'windows'])('accepts the platform %s', (platform) => {
      expect(validate(withMachine({ platform }))).toBe(true)
    })

    it.each(['x64', 'arm64'])('accepts the architecture %s', (arch) => {
      expect(validate(withMachine({ arch }))).toBe(true)
    })

    it('accepts a machine that is not trusted, with no architecture and no commitment, and a commitment with a single key', () => {
      expect(validate(withMachine({ trusted: false }))).toBe(true)
      expect(validate(withCommitment({}))).toBe(true)
      expect(validate(withCommitment({ lowPriority: false }))).toBe(true)
      expect(validate(withCommitment({ maxMemoryGb: 0.5 }))).toBe(true)
    })

    // #1420: what the onboarding of a machine records beside the caps, each optional and additive
    it('accepts a time zone, a load threshold and the sites to protect, each on its own, at their bounds', () => {
      for (const timezone of ['UTC', 'Europe/Paris', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5', `Europe/${'a'.repeat(57)}`]) expect(validate(withCommitment({ timezone }))).toBe(true)
      for (const maxLoadPerCore of [0.01, 0.7, 1, 16]) expect(validate(withCommitment({ maxLoadPerCore }))).toBe(true)
      for (const maxResponseMs of [50, 800, 60000]) expect(validate(withCommitment({ protect: [{ label: 'blog', maxResponseMs }] }))).toBe(true)
      expect(
        validate(
          withCommitment({
            protect: [
              { label: 'blog', maxResponseMs: 800 },
              { label: 'a'.repeat(32), maxResponseMs: 50 }
            ]
          })
        )
      ).toBe(true)
    })

    // #1417: how a machine is driven (an executor publishes its statuses, or it is a self-hosted runner), optional and additive
    it.each(['executor', 'runner'])('accepts the via %s of a machine, and a machine that says nothing of it', (via) => {
      expect(validate(withMachine({ via }))).toBe(true)
      expect(validate(withMachine())).toBe(true)
    })

    it.each([['ssh'], ['Runner'], [''], [null], [7], [['runner']]])('refuses a via of %p', (via) => {
      expect(validate(withMachine({ via }))).toBe(false)
    })

    it('accepts both modes of a policy, the auto one being refused by the CLI and not by the schema', () => {
      for (const mode of CI_POLICY_MODES) expect(validate(withPolicy({ mode }))).toBe(true)
    })

    it('accepts the four kinds of work in a placement, and a placement with some of them', () => {
      expect(validate(withPlacement(Object.fromEntries(CI_KINDS.map((kind) => [kind, 'local']))))).toBe(true)
      expect(validate(withPlacement({ release: 'github' }))).toBe(true)
      expect(validate(withPlacement({}))).toBe(true)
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
      ['a target that is a host name', { to: 'ci.example.com', when: 'loaded' }],
      ['a target with a dot', { to: 'build.box', when: 'loaded' }],
      ['a target that is only digits', { to: '12345', when: 'loaded' }],
      ['a target of 33 characters', { to: 'a'.repeat(33), when: 'loaded' }],
      ['an unknown key of the overflow', { to: 'github', when: 'loaded', limit: 3 }],
      ['an overflow that is a bare string', 'github'],
      ['an overflow that is a list', [{ to: 'github', when: 'loaded' }]]
    ])('refuses %s', (_, overflow) => {
      expect(validate(withOverflow(overflow))).toBe(false)
    })

    it('refuses an unknown key of ci, a ci block that is a bare string, and a ci key misspelt', () => {
      expect(validate(withCi({ runners: [] }))).toBe(false)
      expect(validate(withCi('github'))).toBe(false)
      expect(validate({ ...baseManifest, cI: {} })).toBe(false)
    })

    it.each([
      ['resources that is a list', []],
      ['resources that is a bare string', 'github'],
      ['an unknown key of resources', { farm: [] }],
      ['an unknown key of GitHub', { github: { runners: 3 } }],
      ['a plan that is none of the four', { github: { plan: 'gold' } }],
      ['a plan with another case', { github: { plan: 'Free' } }],
      ['a trust flag of GitHub that is a string', { github: { trusted: 'yes' } }],
      ['a trust flag of GitHub that is a number', { github: { trusted: 1 } }],
      ['a local that records something about this computer', { local: { platform: 'macos' } }],
      ['machines that is an object', { machines: machine() }],
      ['machines that is a string', { machines: 'mac-mini' }]
    ])('refuses %s', (_, resources) => {
      expect(validate(withResources(resources))).toBe(false)
    })

    it.each([
      ['a machine without a label', { label: undefined }],
      ['a machine without a platform', { platform: undefined }],
      ['a machine without the trust flag', { trusted: undefined }],
      ['a platform that is none of the three', { platform: 'freebsd' }],
      ['a platform with another case', { platform: 'Linux' }],
      ['an architecture that is none of the two', { arch: 'arm' }],
      ['a trust flag that is a string', { trusted: 'yes' }],
      ['a label of github', { label: 'github' }],
      ['a label of GitHub', { label: 'GitHub' }],
      ['a label of local', { label: 'local' }],
      ['a label of LOCAL', { label: 'LOCAL' }],
      ['a label that is an IPv4 address', { label: '10.0.0.1' }],
      ['a label that is a host name', { label: 'ci.example.com' }],
      ['a label with a dot', { label: 'build.box' }],
      ['a label that is only digits', { label: '12345' }],
      ['a label of 33 characters', { label: 'a'.repeat(33) }],
      ['a label with a space', { label: 'mac mini' }],
      ['an empty label', { label: '' }]
    ])('refuses %s', (_, extra) => {
      const entry: Record<string, unknown> = { ...machine(), ...extra }
      for (const key of Object.keys(entry)) if (entry[key] === undefined) delete entry[key]
      expect(validate(withResources({ machines: [entry] }))).toBe(false)
    })

    // AC-4: the manifest holds a machine's label, platform, trust flag and commitment, never its address or credentials
    it.each(['host', 'hostname', 'address', 'ip', 'port', 'user', 'username', 'sshKey', 'identityFile', 'token', 'password', 'secret', 'url', 'credentials'])(
      'refuses a machine that carries %s',
      (key) => {
        expect(validate(withMachine({ [key]: 'x' }))).toBe(false)
      }
    )

    it.each([
      ['no core', { maxCores: 0 }],
      ['a fraction of a core', { maxCores: 1.5 }],
      ['cores as a string', { maxCores: '4' }],
      ['no memory', { maxMemoryGb: 0 }],
      ['negative memory', { maxMemoryGb: -1 }],
      ['no disk', { maxDiskGb: 0 }],
      ['disk as a string', { maxDiskGb: '40' }],
      ['low priority as a string', { lowPriority: 'yes' }],
      ['no window', { windows: [] }],
      ['a window with no days', { windows: [{ days: [], from: '20:00', to: '07:00' }] }],
      ['a day that is not one', { windows: [{ days: ['monday'], from: '20:00', to: '07:00' }] }],
      ['a day twice', { windows: [{ days: ['mon', 'mon'], from: '20:00', to: '07:00' }] }],
      ['a time that is not HH:MM', { windows: [{ days: ['mon'], from: '8pm', to: '07:00' }] }],
      ['an hour past 23', { windows: [{ days: ['mon'], from: '24:00', to: '07:00' }] }],
      ['a window with no end', { windows: [{ days: ['mon'], from: '20:00' }] }],
      ['a window with an unknown key', { windows: [{ days: ['mon'], from: '20:00', to: '07:00', tz: 'UTC' }] }],
      ['an unknown key of the commitment', { sites: ['x'] }],
      // #1420: the keys the onboarding adds, and what they never hold
      ['a time zone that is a number', { timezone: 7 }],
      ['a time zone with a space', { timezone: 'Europe/Paris ' }],
      ['a time zone that is an offset', { timezone: 'UTC+1' }],
      ['a time zone with an empty part', { timezone: 'Europe//Paris' }],
      ['a time zone of four parts', { timezone: 'America/Argentina/Buenos_Aires/Extra' }],
      ['a time zone of 65 characters', { timezone: `Europe/${'a'.repeat(58)}` }],
      ['an empty time zone', { timezone: '' }],
      ['no load threshold', { maxLoadPerCore: 0 }],
      ['a negative load threshold', { maxLoadPerCore: -1 }],
      ['a load threshold past 16', { maxLoadPerCore: 16.5 }],
      ['a load threshold as a string', { maxLoadPerCore: '0.7' }],
      ['no protected site', { protect: [] }],
      ['protect as an object', { protect: { label: 'blog', maxResponseMs: 800 } }],
      ['a protected site that is a string', { protect: ['blog'] }],
      ['a protected site with no label', { protect: [{ maxResponseMs: 800 }] }],
      ['a protected site with no threshold', { protect: [{ label: 'blog' }] }],
      ['a protected site labelled with a host name', { protect: [{ label: 'blog.example.com', maxResponseMs: 800 }] }],
      ['a protected site labelled with an address', { protect: [{ label: '10.0.0.1', maxResponseMs: 800 }] }],
      ['a protected site labelled with digits only', { protect: [{ label: '12345', maxResponseMs: 800 }] }],
      ['a protected site labelled with 33 characters', { protect: [{ label: 'a'.repeat(33), maxResponseMs: 800 }] }],
      ['a protected site with a threshold below 50', { protect: [{ label: 'blog', maxResponseMs: 49 }] }],
      ['a protected site with a threshold above 60000', { protect: [{ label: 'blog', maxResponseMs: 60001 }] }],
      ['a protected site with a fraction of a millisecond', { protect: [{ label: 'blog', maxResponseMs: 800.5 }] }],
      ['a protected site with a threshold as a string', { protect: [{ label: 'blog', maxResponseMs: '800' }] }],
      ['a protected site that carries a url', { protect: [{ label: 'blog', maxResponseMs: 800, url: 'https://blog.example.com' }] }],
      ['a protected site that carries a host', { protect: [{ label: 'blog', maxResponseMs: 800, host: 'blog.example.com' }] }],
      // #1423: what an executor does with a job when the machine is busy: wait (the default) or next, and nothing else
      ['whenBusy that is neither wait nor next', { whenBusy: 'later' }],
      ['whenBusy with another case', { whenBusy: 'Wait' }],
      ['whenBusy as a boolean', { whenBusy: true }],
      ['whenBusy as a list', { whenBusy: ['next'] }],
      ['an empty whenBusy', { whenBusy: '' }]
    ])('refuses a commitment with %s', (_, commitment) => {
      expect(validate(withCommitment(commitment))).toBe(false)
    })

    it.each([
      ['a policy without its mode', { resource: 'github' }],
      ['a mode that is none of the two', { mode: 'sometimes' }],
      ['a mode with another case', { mode: 'Fixed' }],
      ['a resource with a dot', { mode: 'fixed', resource: 'ci.example.com' }],
      ['a resource that is a number', { mode: 'fixed', resource: 7 }],
      ['an unknown key of the policy', { mode: 'fixed', limit: 3 }],
      ['a policy that is a bare string', 'fixed']
    ])('refuses %s', (_, policy) => {
      expect(validate(withPolicy(policy))).toBe(false)
    })

    it.each([
      ['a kind of work that is not one', { releases: { secrets: true } }],
      ['a kind with another case', { Release: { secrets: true } }],
      ['a need that is a bare string', { release: 'secrets' }],
      ['a need that is a list', { release: ['secrets'] }],
      ['secrets that is a string', { release: { secrets: 'yes' } }],
      ['secrets that is a number', { release: { secrets: 1 } }],
      ['a platform that is none of the three', { release: { platform: 'freebsd' } }],
      ['a platform with another case', { release: { platform: 'MacOS' } }],
      ['an architecture that is none of the two', { release: { arch: 'arm' } }],
      ['a key of a need that is not one', { release: { secrets: true, trusted: true } }],
      ['an address in a need', { release: { host: '10.0.0.5' } }]
    ])('refuses a needs block with %s', (_, needs) => {
      expect(validate(withNeeds(needs))).toBe(false)
    })

    it.each([
      ['needs that is a bare string', 'secrets'],
      ['needs that is a list', [{ release: { secrets: true } }]]
    ])('refuses %s', (_, needs) => {
      expect(validate(withNeeds(needs))).toBe(false)
    })

    it.each([
      ['a kind of work that is not one', { nightlyy: 'github' }],
      ['a kind with another case', { PrReady: 'local' }],
      ['a resource with a space', { prReady: 'mac mini' }],
      ['a resource that is a host name', { prReady: 'ci.example.com' }],
      ['a resource that is a number', { prReady: 7 }],
      ['a resource that is a list', { prReady: ['local'] }],
      ['a placement that is a bare string', 'local'],
      ['a placement that is a list', [{ prReady: 'local' }]]
    ])('refuses a placement with %s', (_, placement) => {
      expect(validate(withPlacement(placement))).toBe(false)
    })
  })

  describe('the schema and the reader', () => {
    const definitions = schema.definitions

    it('hold the same shape of a label, a target and a resource id, and the same length', () => {
      // #1420: a protected site is named in the shape of a machine, so that its label cannot hold a URL or a host name either
      for (const property of [definitions.ciMachineLabel, definitions.ciResourceId, definitions.ciOverflow.properties.to, definitions.ciProtectedSite.properties.label]) {
        expect(new RegExp(property.pattern).source).toBe(CI_MACHINE_LABEL_PATTERN.source)
        expect(property.maxLength).toBe(CI_MACHINE_LABEL_MAX_LENGTH)
      }
      expect(CI_OVERFLOW_TARGET_PATTERN).toBe(CI_MACHINE_LABEL_PATTERN)
      expect(CI_OVERFLOW_TARGET_MAX_LENGTH).toBe(CI_MACHINE_LABEL_MAX_LENGTH)
      const reserved = new RegExp(definitions.ciMachineLabel.not.pattern)
      for (const id of CI_RESERVED_RESOURCE_IDS) for (const written of [id, id.toUpperCase(), `${id[0].toUpperCase()}${id.slice(1)}`]) expect(reserved.test(written)).toBe(true)
      expect(reserved.test('github-2')).toBe(false)
    })

    it('hold the same values for the condition, the plan, the platform, the architecture, the days, the modes and the kinds', () => {
      expect(definitions.ciOverflow.properties.when.enum).toEqual([...CI_OVERFLOW_CONDITIONS])
      expect(definitions.ciGithubResource.properties.plan.enum).toEqual([...CI_GITHUB_PLANS])
      expect(definitions.ciMachine.properties.platform.enum).toEqual([...CI_PLATFORMS])
      expect(definitions.ciMachine.properties.arch.enum).toEqual([...CI_ARCHES])
      expect(definitions.ciMachine.properties.via.enum).toEqual([...CI_MACHINE_VIAS])
      expect(definitions.ciWindow.properties.days.items.enum).toEqual([...CI_DAYS])
      expect(definitions.ciPolicy.properties.mode.enum).toEqual([...CI_POLICY_MODES])
      expect(Object.keys(definitions.ciPlacement.properties)).toEqual([...CI_KINDS])
      expect(Object.keys(definitions.ciNeeds.properties)).toEqual([...CI_KINDS])
      expect(definitions.ciKindNeeds.properties.platform.enum).toEqual([...CI_PLATFORMS])
      expect(definitions.ciKindNeeds.properties.arch.enum).toEqual([...CI_ARCHES])
      for (const property of [definitions.ciWindow.properties.from, definitions.ciWindow.properties.to]) expect(new RegExp(property.pattern).source).toBe(CI_WINDOW_TIME_PATTERN.source)
    })

    // #1420: the bounds of the keys the onboarding adds
    it('hold the same shape and bounds of a time zone, a load threshold and a protected site', () => {
      const { timezone, maxLoadPerCore } = definitions.ciCommitment.properties
      expect(new RegExp(timezone.pattern).source).toBe(CI_TIMEZONE_PATTERN.source)
      expect(timezone.maxLength).toBe(CI_TIMEZONE_MAX_LENGTH)
      expect(maxLoadPerCore.exclusiveMinimum).toBe(0)
      expect(maxLoadPerCore.maximum).toBe(CI_MAX_LOAD_PER_CORE_LIMIT)
      const { maxResponseMs } = definitions.ciProtectedSite.properties
      expect(maxResponseMs.type).toBe('integer')
      expect(maxResponseMs.minimum).toBe(CI_MAX_RESPONSE_MS_MIN)
      expect(maxResponseMs.maximum).toBe(CI_MAX_RESPONSE_MS_MAX)
      // #1423: the same two words, with no default written in the schema: an absent key is the default, and the schema says which
      expect(definitions.ciCommitment.properties.whenBusy.enum).toEqual([...CI_WHEN_BUSY])
      expect(definitions.ciCommitment.properties.whenBusy.type).toBe('string')
      expect(definitions.ciCommitment.properties.whenBusy.description).toContain(CI_WHEN_BUSY_DEFAULT)
      expect(definitions.ciCommitment.properties.protect.minItems).toBe(1)
      expect(definitions.ciCommitment.properties.protect.items).toEqual({ $ref: '#/definitions/ciProtectedSite' })
    })

    it('hold the same keys of a machine and of a commitment, and the same required ones', () => {
      expect(Object.keys(definitions.ciMachine.properties)).toEqual([...CI_MACHINE_KEYS])
      expect(Object.keys(definitions.ciCommitment.properties)).toEqual([...CI_COMMITMENT_KEYS])
      expect(Object.keys(definitions.ciResources.properties)).toEqual([...CI_RESOURCES_KEYS])
      expect(Object.keys(definitions.ciGithubResource.properties)).toEqual([...CI_GITHUB_KEYS])
      expect(Object.keys(definitions.ciResources.properties.local.properties ?? {})).toEqual([...CI_LOCAL_KEYS])
      expect(Object.keys(definitions.ciWindow.properties)).toEqual([...CI_WINDOW_KEYS])
      expect(Object.keys(definitions.ciProtectedSite.properties)).toEqual([...CI_PROTECT_KEYS])
      expect(Object.keys(definitions.ciKindNeeds.properties)).toEqual([...CI_NEEDS_KEYS])
      // #1479: ci itself, the policy and the overflow, so that every object of the block has its list
      expect(Object.keys(definitions.ciConfig.properties)).toEqual([...CI_KEYS])
      expect(Object.keys(definitions.ciPolicy.properties)).toEqual([...CI_POLICY_KEYS])
      expect(Object.keys(definitions.ciOverflow.properties)).toEqual([...CI_OVERFLOW_KEYS])
      expect(definitions.ciMachine.required).toEqual(['label', 'platform', 'trusted'])
      expect(definitions.ciOverflow.required).toEqual(['to', 'when'])
      expect(definitions.ciPolicy.required).toEqual(['mode'])
      expect(definitions.ciWindow.required).toEqual(['days', 'from', 'to'])
      expect(definitions.ciProtectedSite.required).toEqual(['label', 'maxResponseMs'])
    })

    it('refuse every key that is not listed, in every object of the block: no address, no credential, nothing a later release has not declared', () => {
      for (const name of [
        'ciConfig',
        'ciResources',
        'ciGithubResource',
        'ciMachine',
        'ciCommitment',
        'ciWindow',
        'ciProtectedSite',
        'ciNeeds',
        'ciKindNeeds',
        'ciPolicy',
        'ciPlacement',
        'ciOverflow'
      ]) {
        expect(definitions[name].additionalProperties).toBe(false)
      }
      expect(definitions.ciResources.properties.local.additionalProperties).toBe(false)
      expect(Object.keys(definitions.ciConfig.properties)).toEqual(['resources', 'needs', 'policy', 'placement', 'overflow'])
    })

    // A hand-edited manifest is read without the schema (the CLI does not run it): whatever the schema refuses, the reader reports, and whatever the
    // schema accepts, the reader reads without a word, but for the differences listed below.
    it.each([
      ['no key', baseManifest],
      ['an empty ci block', withCi({})],
      ['the default block', withCi(defaultCiBlock())],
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
      ['a ci block that is a string', withCi('github')],
      ['resources that is a string', withResources('github')],
      ['a plan that is none of the four', withResources({ github: { plan: 'gold' } })],
      ['a plan', withResources({ github: { plan: 'team' } })],
      ['machines that is a string', withResources({ machines: 'mac-mini' })],
      ['a lent machine', withMachine({ arch: 'x64' })],
      ['a machine with no platform', withMachine({ platform: undefined })],
      ['a machine with an unknown platform', withMachine({ platform: 'freebsd' })],
      ['a machine with no trust flag', withMachine({ trusted: undefined })],
      ['a machine labelled github', withMachine({ label: 'github' })],
      ['a machine labelled Local', withMachine({ label: 'Local' })],
      ['a machine labelled with an address', withMachine({ label: '10.0.0.1' })],
      ['a machine labelled with a host name', withMachine({ label: 'ci.example.com' })],
      ['a machine that carries a host', withMachine({ host: '10.0.0.5' })],
      ['a machine that carries a token', withMachine({ token: 'x' })],
      // AC-4: an address or a credential is refused wherever it is put in ci.resources, by the schema as by the reader (#1415)
      ['resources that carry a host', withResources({ host: '10.0.0.5' })],
      ['resources that carry a key a later release adds', withResources({ farm: [] })],
      ['GitHub that carries a token', withResources({ github: { plan: 'free', token: 'x' } })],
      ['GitHub that carries a key a later release adds', withResources({ github: { runners: 3 } })],
      ['local that carries a host', withResources({ local: { host: '10.0.0.5' } })],
      ['local that carries a key a later release adds', withResources({ local: { cores: 8 } })],
      ['a commitment that carries an ssh host and a password', withCommitment({ maxCores: 2, sshHost: '10.0.0.5', password: 'x' })],
      ['a commitment that carries a key a later release adds', withCommitment({ maxCores: 2, sites: ['x'] })],
      ['a window that carries a password', withCommitment({ windows: [{ days: ['mon'], from: '20:00', to: '07:00', password: 'x' }] })],
      ['a window that carries a time zone', withCommitment({ windows: [{ days: ['mon'], from: '20:00', to: '07:00', tz: 'UTC' }] })],
      ['a machine with a commitment that holds', withCommitment({ maxCores: 4, maxMemoryGb: 8, maxDiskGb: 40, lowPriority: true, windows: [{ days: ['mon'], from: '20:00', to: '07:00' }] })],
      ['a commitment with no core', withCommitment({ maxCores: 0 })],
      ['a commitment with a fraction of a core', withCommitment({ maxCores: 1.5 })],
      ['a commitment with no memory', withCommitment({ maxMemoryGb: 0 })],
      ['a commitment with disk as a string', withCommitment({ maxDiskGb: '40' })],
      ['a commitment with no window', withCommitment({ windows: [] })],
      ['a commitment with a window that has a time past 23', withCommitment({ windows: [{ days: ['mon'], from: '24:00', to: '07:00' }] })],
      ['a commitment with a day twice', withCommitment({ windows: [{ days: ['mon', 'mon'], from: '20:00', to: '07:00' }] })],
      ['a commitment that is a string', withCommitment('always')],
      // #1420: the keys the onboarding adds to a commitment, and what the reader and the schema both refuse in them
      ['a commitment with a time zone', withCommitment({ timezone: 'Europe/Paris' })],
      ['a commitment with utc as its time zone', withCommitment({ timezone: 'UTC' })],
      ['a commitment with a time zone that is a number', withCommitment({ timezone: 7 })],
      ['a commitment with a time zone that is an offset', withCommitment({ timezone: 'UTC+1' })],
      ['a commitment with a time zone of 65 characters', withCommitment({ timezone: `Europe/${'a'.repeat(58)}` })],
      ['a commitment with a load threshold', withCommitment({ maxLoadPerCore: 0.7 })],
      ['a commitment with a load threshold past 16', withCommitment({ maxLoadPerCore: 17 })],
      ['a commitment with no load threshold', withCommitment({ maxLoadPerCore: 0 })],
      ['a commitment with a load threshold as a string', withCommitment({ maxLoadPerCore: '0.7' })],
      ['a commitment that protects a site', withCommitment({ protect: [{ label: 'blog', maxResponseMs: 800 }] })],
      [
        'a commitment that protects two sites',
        withCommitment({
          protect: [
            { label: 'blog', maxResponseMs: 800 },
            { label: 'shop', maxResponseMs: 500 }
          ]
        })
      ],
      ['a commitment that protects no site', withCommitment({ protect: [] })],
      ['a commitment that protects a site named by a host name', withCommitment({ protect: [{ label: 'blog.example.com', maxResponseMs: 800 }] })],
      ['a commitment that protects a site with a threshold of 49', withCommitment({ protect: [{ label: 'blog', maxResponseMs: 49 }] })],
      ['a commitment that protects a site with a threshold of 60001', withCommitment({ protect: [{ label: 'blog', maxResponseMs: 60001 }] })],
      ['a commitment that protects a site with a fractional threshold', withCommitment({ protect: [{ label: 'blog', maxResponseMs: 800.5 }] })],
      ['a commitment that protects a site that carries a url', withCommitment({ protect: [{ label: 'blog', maxResponseMs: 800, url: 'https://blog.example.com' }] })],
      ['a commitment that protects a site with no threshold', withCommitment({ protect: [{ label: 'blog' }] })],
      // #1423: whenBusy, the last key of a commitment
      ['a commitment that waits when busy', withCommitment({ maxCores: 2, whenBusy: 'wait' })],
      ['a commitment that goes to the next resource when busy', withCommitment({ maxCores: 2, whenBusy: 'next' })],
      ['a commitment with a way of being busy that is neither', withCommitment({ maxCores: 2, whenBusy: 'later' })],
      ['a commitment with whenBusy as a boolean', withCommitment({ whenBusy: true })],
      ['a commitment with a key that no release declares', withCommitment({ maxCores: 2, onBusy: 'wait' })],
      ['a fixed policy', withPolicy({ mode: 'fixed' })],
      ['a policy on github', withPolicy({ mode: 'fixed', resource: 'github' })],
      ['a policy with no mode', withPolicy({ resource: 'github' })],
      ['a policy with a mode that is none of the two', withPolicy({ mode: 'sometimes' })],
      ['a policy that is a string', withPolicy('fixed')],
      ['a placement with every kind', withPlacement({ agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' })],
      ['a placement with a kind that is not one', withPlacement({ nightlyy: 'github' })],
      ['a placement value that is a number', withPlacement({ prReady: 7 })],
      ['a placement value with a space', withPlacement({ prReady: 'mac mini' })],
      ['a placement that is a string', withPlacement('local')],
      // #1416: what a kind needs, and whether GitHub keeps the secrets of the jobs
      ['no needs', withNeeds({})],
      ['a need that GitHub meets, since GitHub keeps the secrets', withCi({ resources: { github: { trusted: true } }, needs: { release: { secrets: true } } })],
      ['a need of a platform on a kind that runs on GitHub', withNeeds({ nightly: { platform: 'windows', arch: 'arm64' } })],
      ['needs that is a string', withNeeds('secrets')],
      ['needs that is a list', withNeeds([])],
      ['a kind of needs that is not one', withNeeds({ releases: { secrets: true } })],
      ['a need that is a string', withNeeds({ release: 'secrets' })],
      ['secrets that is a string', withNeeds({ release: { secrets: 'yes' } })],
      ['a platform that is none of the three', withNeeds({ release: { platform: 'freebsd' } })],
      ['an architecture that is none of the two', withNeeds({ release: { arch: 'arm' } })],
      ['a need that carries an address', withNeeds({ release: { host: '10.0.0.5' } })],
      ['a trust flag of GitHub', withResources({ github: { trusted: true } })],
      ['a trust flag of GitHub that is a string', withResources({ github: { trusted: 'yes' } })],
      // #1479: a key that ci, the policy or the overflow never holds, which the reader used to ignore
      ['a key of ci that a later release adds', withCi({ overflow: { to: 'github', when: 'loaded' }, runners: [] })],
      ['a ci block that carries a token', withCi({ ...defaultCiBlock(), token: 'x' })],
      ['a key of the overflow that a later release adds', withOverflow({ to: 'github', when: 'loaded', limit: 3 })],
      ['an overflow that carries a host', withOverflow({ to: 'github', when: 'loaded', host: '10.0.0.5' })],
      ['a key of the policy that a later release adds', withPolicy({ mode: 'fixed', limit: 3 })],
      ['a policy that carries a token', withPolicy({ mode: 'fixed', resource: 'github', token: 'x' })]
    ])('agree on %s', (_, manifest) => {
      expect(readCiPlacement(manifest).issues.length === 0).toBe(validate(manifest))
    })

    // The differences are deliberate, and each is the reader being the stricter or the more lenient one on purpose.
    describe('differ, on purpose', () => {
      const declared = { machines: [machine()] }

      it.each([
        ['a placement that names a machine nobody declared', withPlacement({ prReady: 'mac-mini' })],
        ['a policy resource that names a machine nobody declared', withPolicy({ mode: 'fixed', resource: 'mac-mini' })],
        ['an overflow that names a machine nobody declared', withOverflow({ to: 'mac-mini', when: 'loaded' })],
        ['an overflow to local, which is this computer', withCi({ overflow: { to: 'local', when: 'loaded' } })],
        ['an overflow to GitHub, with a capital', withOverflow({ to: 'GitHub', when: 'loaded' })],
        ['two machines of one label', withResources({ machines: [machine(), machine({ platform: 'linux' })] })],
        ['two machines of one label, with another case', withResources({ machines: [machine(), machine({ label: 'MAC-MINI' })] })],
        ['a window whose from and to are the same', withCommitment({ windows: [{ days: ['sat'], from: '10:00', to: '10:00' }] })],
        // #1420: a schema holds the shape of a time zone, and only the reader can ask whether the zone exists, or is spelled as it is
        ['a time zone that has the shape of one and does not exist', withCommitment({ timezone: 'Mars/Olympus_Mons' })],
        ['a time zone that only differs from a real one by its case', withCommitment({ timezone: 'europe/paris' })],
        [
          'two protected sites of one label, with another case',
          withCommitment({
            protect: [
              { label: 'blog', maxResponseMs: 800 },
              { label: 'BLOG', maxResponseMs: 500 }
            ]
          })
        ],
        ['the auto mode, which the CLI refuses until a later release', withPolicy({ mode: 'auto' })],
        // #1423: whenBusy is an executor's: a schema cannot say that a machine is a runner, which is the one case where nothing reads it
        ['whenBusy on a machine registered as a self-hosted runner', withMachine({ via: 'runner', platform: 'linux', commitment: { whenBusy: 'next' } })],
        // #1416: a schema cannot say that a need is met by a resource that is declared, so the reader is the only one to say that a kind has no resource
        ['a release that needs secrets, with no resource that may hold them', withNeeds({ release: { secrets: true } })],
        [
          'a release bound to macos, recorded on a machine that is linux',
          withCi({ resources: { machines: [machine({ platform: 'linux' })] }, needs: { release: { platform: 'macos' } }, placement: { release: 'mac-mini' } })
        ]
      ])('on %s: the schema holds its shape, the reader refuses it', (_name, manifest) => {
        expect(validate(manifest)).toBe(true)
        expect(readCiPlacement(manifest).issues.length).toBeGreaterThan(0)
      })

      it('on a name that is declared: the reader takes it, with the same shape the schema holds', () => {
        const manifest = withCi({ resources: declared, policy: { mode: 'fixed', resource: 'mac-mini' }, placement: { prReady: 'mac-mini' }, overflow: { to: 'mac-mini', when: 'loaded' } })
        expect(validate(manifest)).toBe(true)
        expect(readCiPlacement(manifest).issues).toEqual([])
      })
    })
  })
})
