import Ajv from 'ajv'
import { readFileSync } from 'fs'
import path from 'path'
import ts from 'typescript'

import { BRANCH_PLACES } from '../../../lines/branches'
import { LINES_MILESTONES_SOURCES, LINES_SCHEMA_VERSION, LINE_ISSUES, LINE_ISSUE_SEVERITIES, LINE_KINDS, STRAY_REASONS, resolveLines, type LinesReport } from '../../../lines/resolve'
import { MILESTONE_UNAVAILABLE } from '../../../lines/milestones'
import { readLineSettings } from '../../../lines/settings'
import { branchesRead, milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1433 (FR-LINES-002) — `schemas/lines.schema.json` is the contract of `sf workflow line list --json`, which MoltenTerm
// reads. It is published by hand and the TypeScript types are written by hand: nothing but this spec keeps them one thing.

const root = path.resolve(__dirname, '../../../..')
const schema = JSON.parse(readFileSync(path.join(root, 'schemas/lines.schema.json'), 'utf8'))
const resolveSource = ts.createSourceFile('resolve.ts', readFileSync(path.join(root, 'src/lines/resolve.ts'), 'utf8'), ts.ScriptTarget.Latest, true)

// the schema is read as JSON and the samples are mutated into reports the types forbid: neither has a type to speak of
type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any

interface Members {
  names: string[]
  optional: string[]
}

/** The members of the interface `name` of `resolve.ts`, or of the object type literal at `at` inside it (`['sources', 'branches']`). */
function members(name: string, at: string[] = []): Members {
  let list: readonly ts.TypeElement[] | undefined
  ts.forEachChild(resolveSource, (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name) list = node.members
  })
  if (list === undefined) throw new Error(`no interface ${name} in src/lines/resolve.ts`)
  for (const step of at) {
    const property: ts.TypeElement | undefined = list.find((member) => ts.isPropertySignature(member) && member.name.getText(resolveSource) === step)
    if (property === undefined || !ts.isPropertySignature(property) || property.type === undefined || !ts.isTypeLiteralNode(property.type)) throw new Error(`${name}.${at.join('.')} is no object type`)
    list = property.type.members
  }
  const properties = list.filter(ts.isPropertySignature)
  return {
    names: properties.map((member) => member.name.getText(resolveSource)),
    optional: properties.filter((member) => member.questionToken !== undefined).map((member) => member.name.getText(resolveSource))
  }
}

/** The schema of the object at `at` (`['definitions', 'line']`). */
function objectSchema(at: string[]): { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } {
  return at.reduce<Loose>((node, step) => node[step], schema)
}

describe('lines.schema.json is the published contract', () => {
  it('names itself after its file, where the other schemas of the repository are published', () => {
    expect(schema.$id).toBe('https://raw.githubusercontent.com/DiamondForgeFr/SaasFoundryAI/master/schemas/lines.schema.json')
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#')
  })

  it('compiles', () => {
    expect(() => new Ajv({ allErrors: true, strict: false }).compile(schema)).not.toThrow()
  })

  it('pins the schemaVersion the types name', () => {
    expect(schema.properties.schemaVersion.const).toBe(LINES_SCHEMA_VERSION)
    expect(LINES_SCHEMA_VERSION).toBe(1)
  })
})

describe('the objects of the schema have the properties of the TypeScript types, none more and none less', () => {
  it.each([
    ['LinesReport', members('LinesReport'), []],
    ['LinesReport.sources', members('LinesReport', ['sources']), ['properties', 'sources']],
    ['LinesReport.sources.branches', members('LinesReport', ['sources', 'branches']), ['properties', 'sources', 'properties', 'branches']],
    ['Line', members('Line'), ['definitions', 'line']],
    ['LineMilestone', members('LineMilestone'), ['definitions', 'milestone']],
    ['LineStreamInfo', members('LineStreamInfo'), ['definitions', 'stream']],
    ['LineIssue', members('LineIssue'), ['definitions', 'issue']]
  ])('%s', (_name, typed, at) => {
    const found = objectSchema(at)
    expect(Object.keys(found.properties)).toEqual(typed.names)
    // a field the type makes optional is not required; every other field is, so that a consumer can rely on it
    expect(found.required).toEqual(typed.names.filter((name) => !typed.optional.includes(name)))
    expect(found.additionalProperties).toBe(false)
  })

  it('finds the interfaces it compares: the helper reads the source, not nothing', () => {
    expect(members('Line').names).toEqual(['kind', 'branch', 'where', 'order', 'confirmed', 'milestone', 'stream', 'ahead', 'behind'])
  })
})

describe('the enumerations of the schema are the lists the types are written from', () => {
  it('the kinds of a line', () => {
    expect(schema.definitions.line.properties.kind.enum).toEqual([...LINE_KINDS])
  })

  it('the places of a branch', () => {
    expect(schema.definitions.line.properties.where.items.enum).toEqual([...BRANCH_PLACES])
  })

  it('the severities, and the codes of the issues', () => {
    expect(schema.definitions.issue.properties.severity.enum).toEqual([...LINE_ISSUE_SEVERITIES])
    expect(schema.definitions.issue.properties.code.enum).toEqual(Object.keys(LINE_ISSUES))
    for (const severity of Object.values(LINE_ISSUES)) expect(LINE_ISSUE_SEVERITIES).toContain(severity)
  })

  it('the way the milestones were read', () => {
    expect(schema.properties.sources.properties.milestones.enum).toEqual([...LINES_MILESTONES_SOURCES])
    expect(LINES_MILESTONES_SOURCES).toEqual(['read', ...MILESTONE_UNAVAILABLE])
  })

  it('the remote the branches are read from', () => {
    expect(schema.properties.sources.properties.branches.properties.remote.enum).toEqual(['origin', null])
  })

  it('names every reason of a stray branch where it says what the reason holds', () => {
    for (const reason of STRAY_REASONS) expect(schema.definitions.issue.properties.reason.description).toContain(reason)
    for (const reason of MILESTONE_UNAVAILABLE) expect(schema.definitions.issue.properties.reason.description).toContain(reason)
  })
})

describe('what the resolver prints validates against the schema', () => {
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schema)
  const streams = readLineSettings({
    workflow: {
      lines: {
        streams: [
          { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] },
          { name: 'platform', label: 'Platform' }
        ]
      }
    }
  }).settings
  const train = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-03-01'), milestone('v1.8.0', '2027-02-01'), milestone('v1.5.0', '2026-11-27', 'closed'), milestone('next'))
  const base = { workingBranch: 'develop', settings: streams, releasePattern: 'rc-{version}' }

  const reports: Array<[string, LinesReport]> = [
    ['a full project', resolveLines({ ...base, branches: branchesRead(['develop', 'rc-1.6.0', 'milestone/1.7.0', 'milestone/1.8.0', 'stream/skylode']), milestones: train })],
    [
      'a project with an error, strays and every kind of issue',
      resolveLines({
        ...base,
        settingIssues: [{ path: 'workflow.lines.sync', issue: 'x', remediation: 'y' }],
        branches: { ...branchesRead(['develop', 'rc-1.6.0', 'rc-1.7.0', 'milestone/next', 'milestone/1.5.0', 'milestone/1.9.0', 'stream/ghost'], ['local'], null), fetchError: 'no route' },
        milestones: train
      })
    ],
    [
      'a project read offline',
      resolveLines({ ...base, branches: branchesRead(['develop', 'rc-1.6.0', 'milestone/1.7.0', 'stream/skylode']), milestones: { ok: false, reason: 'offline', detail: '--no-network was given' } })
    ],
    ['a project with nothing but its working branch', resolveLines({ ...base, branches: branchesRead(['develop']), milestones: milestonesRead() })],
    [
      'a milestone line before the working milestone, and a milestone with no due date',
      resolveLines({
        ...base,
        branches: branchesRead(['develop', 'rc-1.6.0', 'milestone/1.7.0']),
        milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28'), milestone('v1.9.0'))
      })
    ],
    [
      'two milestones of one version and a branch that matches two patterns',
      resolveLines({
        ...base,
        settings: { ...streams, branchNaming: { ...streams.branchNaming, milestone: 'rc-{version}' } },
        branches: branchesRead(['develop', 'rc-1.6.0']),
        milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2027-01-15'))
      })
    ],
    [
      'a version with two lines, two milestones, and the milestone of a stream',
      resolveLines({
        ...base,
        settings: readLineSettings({ workflow: { lines: { streams: [{ name: 'platform', label: 'Platform', milestones: ['v2.0.0'] }] } } }).settings,
        branches: branchesRead(['develop', 'rc-1.6.0', 'milestone/1.6.0', 'milestone/1.7.0', 'milestone/v1.7.0', 'milestone/1.9.0', 'milestone/2.0.0', 'stream/platform']),
        milestones: milestonesRead(
          milestone('v1.6.0', '2026-12-31'),
          milestone('v1.7.0', '2027-01-31'),
          milestone('v1.9.0', '2027-03-31'),
          milestone('1.9.0', '2027-04-30'),
          milestone('v2.0.0', '2027-05-31')
        )
      })
    ],
    [
      'a release line that comes after the working milestone',
      resolveLines({ ...base, branches: branchesRead(['develop', 'rc-1.8.0']), milestones: milestonesRead(milestone('v1.7.0', '2026-12-31'), milestone('v1.8.0', '2027-01-31')) })
    ],
    [
      'two milestones of one version, one of them closed',
      resolveLines({ ...base, branches: branchesRead(['develop', 'rc-1.6.0']), milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2026-10-01', 'closed')) })
    ]
  ]

  it.each(reports)('%s', (_name, report) => {
    const ok = validate(report)
    if (!ok) throw new Error(JSON.stringify(validate.errors, null, 2))
    expect(ok).toBe(true)
    // and after the trip through JSON that a consumer makes
    expect(validate(JSON.parse(JSON.stringify(report)))).toBe(true)
  })

  it('covers every code the resolver can print, and every reason of a stray branch', () => {
    const issues = reports.flatMap(([, report]) => report.issues)
    expect(new Set(issues.map((entry) => entry.code))).toEqual(new Set(Object.keys(LINE_ISSUES)))
    expect(new Set(issues.filter((entry) => entry.code === 'stray-branch').map((entry) => entry.reason))).toEqual(new Set(STRAY_REASONS))
  })

  describe('and rejects what the contract does not allow', () => {
    const valid = (): Loose => JSON.parse(JSON.stringify(reports[0][1]))
    const rejects = (change: (report: Loose) => void): boolean => {
      const report = valid()
      change(report)
      return !validate(report)
    }

    it.each([
      ['a new schemaVersion', (report: Loose) => (report.schemaVersion = 2)],
      ['a missing field of the report', (report: Loose) => delete report.sources],
      ['a field the contract does not name', (report: Loose) => (report.extra = true)],
      ['a missing field of a line', (report: Loose) => delete report.lines[0].confirmed],
      ['a field of a line the contract does not name', (report: Loose) => (report.lines[0].rank = 1)],
      ['a kind that is none', (report: Loose) => (report.lines[0].kind = 'hotfix')],
      ['a place that is none', (report: Loose) => (report.lines[0].where = ['upstream'])],
      ['an order that is a string', (report: Loose) => (report.lines[0].order = '0')],
      ['a milestone with a timestamp for a due date', (report: Loose) => (report.lines[0].milestone.dueOn = '2026-12-31T08:00:00Z')],
      ['a milestone that lacks its version', (report: Loose) => delete report.lines[0].milestone.version],
      ['a stream that lacks its label', (report: Loose) => delete report.lines.find((line: Loose) => line.stream !== null).stream.label],
      ['a way of reading the milestones that is none', (report: Loose) => (report.sources.milestones = 'cached')],
      ['a remote that is not origin', (report: Loose) => (report.sources.branches.remote = 'upstream')],
      [
        'an issue code that is none',
        (report: Loose) => report.issues.push({ code: 'whatever', severity: 'info', message: 'm', remediation: 'r', branches: [], milestones: [], byDueDate: null, byVersion: null, reason: null })
      ],
      [
        'a severity that is none',
        (report: Loose) => report.issues.push({ code: 'no-remote', severity: 'fatal', message: 'm', remediation: 'r', branches: [], milestones: [], byDueDate: null, byVersion: null, reason: null })
      ],
      [
        'an issue with no remediation',
        (report: Loose) => report.issues.push({ code: 'no-remote', severity: 'info', message: 'm', branches: [], milestones: [], byDueDate: null, byVersion: null, reason: null })
      ]
    ])('%s', (_name, change) => {
      expect(rejects(change)).toBe(true)
    })

    it('accepts the sample itself, so that every rejection above is the change and not the sample', () => {
      expect(rejects(() => undefined)).toBe(false)
    })
  })
})
