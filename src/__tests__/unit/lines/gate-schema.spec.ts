import Ajv from 'ajv'
import { readFileSync } from 'fs'
import path from 'path'
import ts from 'typescript'

import { GATE_ACTIONS, GATE_REASONS, GATE_SCHEMA_VERSION, GATE_VERDICTS, WAY_OUT_KINDS, judgeMilestoneGate, type MilestoneGateJudgement, type MilestoneGateResult } from '../../../lines/gate'
import type { OpenTicket, OpenTicketRead } from '../../../lines/open-tickets'
import { milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1436 (FR-LINES-005) — `schemas/line-gate.schema.json` is the contract of `sf workflow line gate --json`, which MoltenTerm and the
// freeze of `sf workflow line create` read. It is published by hand and the TypeScript types are written by hand: nothing but this
// spec keeps them one thing.

const root = path.resolve(__dirname, '../../../..')
const schema = JSON.parse(readFileSync(path.join(root, 'schemas/line-gate.schema.json'), 'utf8'))
const sourceOf = (file: string) => ts.createSourceFile(file, readFileSync(path.join(root, 'src/lines', file), 'utf8'), ts.ScriptTarget.Latest, true)
const sources = { 'gate.ts': sourceOf('gate.ts'), 'open-tickets.ts': sourceOf('open-tickets.ts') }

// the schema is read as JSON: it has no type to speak of
type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any

interface Members {
  names: string[]
  optional: string[]
}

/** The members of the interface `name` of `file`. */
function members(file: keyof typeof sources, name: string): Members {
  let list: readonly ts.TypeElement[] | undefined
  ts.forEachChild(sources[file], (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name) list = node.members
  })
  if (list === undefined) throw new Error(`no interface ${name} in src/lines/${file}`)
  const properties = list.filter(ts.isPropertySignature)
  return {
    names: properties.map((member) => member.name.getText(sources[file])),
    optional: properties.filter((member) => member.questionToken !== undefined).map((member) => member.name.getText(sources[file]))
  }
}

const at = (path: string[]): Loose => path.reduce<Loose>((node, step) => node[step], schema)

describe('line-gate.schema.json is the published contract', () => {
  it('names itself after its file, where the other schemas of the repository are published', () => {
    expect(schema.$id).toBe('https://raw.githubusercontent.com/DiamondForgeFr/SaasFoundryAI/master/schemas/line-gate.schema.json')
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#')
  })

  it('compiles', () => {
    expect(() => new Ajv({ allErrors: true, strict: false }).compile(schema)).not.toThrow()
  })

  it('pins the schemaVersion the types name', () => {
    expect(schema.properties.schemaVersion.const).toBe(GATE_SCHEMA_VERSION)
    expect(GATE_SCHEMA_VERSION).toBe(1)
  })
})

describe('the objects of the schema have the properties of the TypeScript types, none more and none less', () => {
  it.each([
    ['MilestoneGateResult', members('gate.ts', 'MilestoneGateResult'), []],
    ['GateTarget', members('gate.ts', 'GateTarget'), ['properties', 'target']],
    ['GateMilestone', members('gate.ts', 'GateMilestone'), ['properties', 'milestone', 'oneOf', '1']],
    ['OpenTicket', members('open-tickets.ts', 'OpenTicket'), ['definitions', 'ticket']],
    ['WayOut', members('gate.ts', 'WayOut'), ['definitions', 'wayOut']]
  ])('%s', (_name, typed, where) => {
    const found = at(where)
    expect(Object.keys(found.properties)).toEqual(typed.names)
    // a field the type makes optional is not required; every other field is, so that a consumer can rely on it
    expect(found.required).toEqual(typed.names.filter((name) => !typed.optional.includes(name)))
    expect(found.additionalProperties).toBe(false)
  })

  it('finds the interfaces it compares: the helper reads the source, not nothing', () => {
    expect(members('open-tickets.ts', 'OpenTicket').names).toEqual(['ticket', 'title', 'url', 'parent'])
  })
})

describe('the enumerations of the schema are the lists the types are written from', () => {
  it('the actions', () => {
    expect(schema.properties.action.enum).toEqual([...GATE_ACTIONS])
  })

  it('the verdicts, and the reasons with the verdict each belongs to', () => {
    expect(schema.properties.verdict.enum).toEqual([...GATE_VERDICTS])
    expect(schema.properties.reason.enum).toEqual(Object.keys(GATE_REASONS))
    for (const verdict of Object.values(GATE_REASONS)) expect(GATE_VERDICTS).toContain(verdict)
  })

  it('names every reason where it says what the reason holds', () => {
    for (const reason of Object.keys(GATE_REASONS)) expect(schema.properties.reason.description).toContain(reason)
  })

  it('the kinds of a way out', () => {
    expect(schema.definitions.wayOut.properties.kind.enum).toEqual([...WAY_OUT_KINDS])
  })
})

describe('what the gate prints validates against the schema', () => {
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schema)
  const ticket = (id: string, over: Partial<OpenTicket> = {}): OpenTicket => ({ ticket: id, title: `ticket ${id}`, url: null, parent: null, ...over })
  const tickets = (...list: OpenTicket[]): OpenTicketRead => ({ ok: true, tickets: list })
  const TRAIN = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'))
  const base: MilestoneGateJudgement = { action: 'freeze', target: { branch: null, version: '1.6.0' }, milestones: TRAIN, openTickets: tickets() }

  /** One sample for each reason: the spec below checks that none is missing. */
  const samples: Array<[string, MilestoneGateResult]> = [
    ['no-milestones', judgeMilestoneGate({ ...base, milestones: { ok: false, reason: 'unsupported', detail: 'no workflow skill in this project' }, openTickets: undefined })],
    ['no-milestone', judgeMilestoneGate({ ...base, target: { branch: null, version: '9.9.9' }, openTickets: undefined })],
    ['milestone-clear', judgeMilestoneGate({ ...base, releaseTicket: '1436', openTickets: tickets(ticket('1436', { parent: '1431' }), ticket('1431')) })],
    [
      'open-tickets',
      judgeMilestoneGate({
        ...base,
        action: 'release',
        target: { branch: 'rc-1.6.0', version: '1.6.0' },
        openTickets: tickets(ticket('1450', { url: 'https://example.test/1450', parent: '1431' }), ticket('1451'))
      })
    ],
    ['milestone-duplicate', judgeMilestoneGate({ ...base, milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2027-01-15')), openTickets: undefined })],
    ['milestones-unreadable', judgeMilestoneGate({ ...base, milestones: { ok: false, reason: 'failed', detail: 'HTTP 403' }, openTickets: undefined })],
    ['open-tickets-unreadable', judgeMilestoneGate({ ...base, openTickets: { ok: false, reason: 'failed', detail: 'HTTP 502' } })],
    ['lines-unreadable', { ...judgeMilestoneGate({ ...base, openTickets: undefined }), verdict: 'unknown', reason: 'lines-unreadable', detail: 'x', remediation: 'y' }]
  ]

  it.each(samples)('%s', (reason, result) => {
    expect(result.reason).toBe(reason)
    const ok = validate(result)
    if (!ok) throw new Error(JSON.stringify(validate.errors, null, 2))
    expect(ok).toBe(true)
    // and after the trip through JSON that a consumer makes
    expect(validate(JSON.parse(JSON.stringify(result)))).toBe(true)
  })

  it('covers every reason the gate can give', () => {
    expect(samples.map(([reason]) => reason).sort()).toEqual(Object.keys(GATE_REASONS).sort())
  })

  it('refuses a result the contract does not name: an unknown field, a verdict it does not have', () => {
    const [, result] = samples[0]
    expect(validate({ ...result, extra: true })).toBe(false)
    expect(validate({ ...result, verdict: 'maybe' })).toBe(false)
    expect(validate({ ...result, schemaVersion: 2 })).toBe(false)
    expect(validate({ ...result, openTickets: [{ ticket: '1', title: 't', url: null }] })).toBe(false)
  })
})
