import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import Ajv from 'ajv'

import { workflowConfigIssues } from '../../../commands/workflow'
import { WORKFLOW_PRESETS } from '../../../prompts/workflow.prompts'
import type { SaaSFoundryManifest } from '../../../types'
import { readJiraMapping, type JiraMappingFault } from '../../../workflow/jira-mapping'
import { spawnSync } from '../../helpers/bounded-child'
import table from '../../fixtures/jira-mapping/cases.json'

/**
 * One Jira mapping (#1577): the table of fixtures/jira-mapping runs through `src/workflow/jira-mapping.ts` and `lib/mapping.sh` of the Jira adapter, which
 * must give the same mapping or the same faults in the same words, and through the manifest schema for what a schema can say. The bash is /bin/bash, 3.2
 * on macOS and 5 on Linux; `npm run test:jq-compat` runs this file again under the jq of the GitHub runner.
 */
const ROOT = path.resolve(__dirname, '../../../..')
const HELPER = path.join(ROOT, 'scaffolds/skills-templates/tools/jira/lib/mapping.sh')

interface Case {
  name: string
  /** Paths of the workflow block to set, `%` standing for a dot inside a key, and "$absent" for a removal. */
  set?: Record<string, unknown>
  absent?: boolean
  unmapped?: string[]
  refused?: string[]
  /** What the schema makes of the block: it takes it unless the row says otherwise. */
  schema?: 'refuses' | 'skip'
  says?: string[]
}
type Tree = Record<string, unknown>

function manifestOf(row: Pick<Case, 'set'>): { workflow: Tree } {
  const workflow = JSON.parse(JSON.stringify({ ...table.workflow, jira: table.jira })) as Tree
  for (const [target, value] of Object.entries(row.set ?? {})) {
    const keys = target.split('.').map((key) => key.replace(/%/g, '.'))
    const last = keys.pop() as string
    const parent = keys.reduce((node, key) => node[key] as Tree, workflow)
    if (value === '$absent') delete parent[last]
    else parent[last] = value
  }
  return { workflow }
}

let dir: string
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sf-jira-mapping-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function write(content: unknown): string {
  const file = path.join(dir, 'manifest.json')
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  return file
}

/** Sources the helper, loads the manifest and runs `body`, with `values` as "$1"… */
function shell(manifest: string, body: string, values: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const script = `. "$SF_HELPER" || exit 90\njira_mapping_load "$SF_MANIFEST" || exit $?\n${body}`
  const result = spawnSync('/bin/bash', ['-c', script, 'bash', ...values], { encoding: 'utf8', env: { ...process.env, SF_HELPER: HELPER, SF_MANIFEST: manifest } })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const printed = (faults: JiraMappingFault[]): string => faults.map(({ issue, remediation }) => `✗ ${issue}.\n  ${remediation}\n`).join('')

const cases = table.cases as Case[]
const rows = cases.map((row) => [row.name, row] as const)

describe('the two readers', () => {
  it.each(rows)('%s', (_name, row) => {
    const manifest = manifestOf(row)
    const read = readJiraMapping(manifest)
    const loaded = shell(write(manifest), 'printf "%s\\n%s\\n" "$JIRA_MAPPING_STATE" "$JIRA_MAPPING"')

    if (row.refused) {
      if (read.ok) throw new Error('accepted')
      expect(read.faults.map(({ code }) => code)).toEqual(row.refused)
      expect(loaded).toEqual({ status: 2, stdout: '', stderr: printed(read.faults) })
      for (const text of row.says ?? []) expect(loaded.stderr).toContain(text)
      // The value of a key, a key that is no name, an email: none is printed
      expect(loaded.stderr).not.toMatch(/canary|your-domain/)
      return
    }
    if (!read.ok) throw new Error(printed(read.faults))
    expect(loaded).toMatchObject({ status: 0, stderr: '' })
    const [state, mapping] = loaded.stdout.split('\n')
    expect(state).toBe(row.absent ? 'absent' : 'ok')
    expect(mapping === '' ? undefined : JSON.parse(mapping)).toEqual(read.mapping)
    if (!row.absent) expect(read.mapping?.unmappedTypes).toEqual(row.unmapped ?? [])
  })

  it('gives the statuses in the order and under the names of the workflow, whatever the block writes', () => {
    const read = readJiraMapping(manifestOf({ set: { statuses: ['DONE', 'Backlog', 'In Progress'] } }))
    expect(read.ok && read.mapping?.statuses).toEqual([
      { logical: 'DONE', id: '10003' },
      { logical: 'Backlog', id: '10001' },
      { logical: 'In Progress', id: '10002' }
    ])
  })

  // They turn the direction of what is around them, or show nothing: a name could read as another one
  it.each(['\u202a', '\u202e', '\u2066', '\u2069', '\u200b', '\u200e', '\u200f', '\u2060', '\ufeff'])('refuses a name that holds %j, and prints none of it', (character) => {
    const manifest = manifestOf({ set: { 'jira.statuses.Done.name': `Do${character}ne` } })
    const read = readJiraMapping(manifest)
    expect(!read.ok && read.faults.map(({ code }) => code)).toEqual(['name'])
    const loaded = shell(write(manifest), '')
    expect(loaded.status).toBe(2)
    expect(loaded.stderr).not.toContain(character)
    expect(schemaTakes(manifest.workflow.jira)).toBe(false)
  })

  it.each(['\u2029', '\u202f', '\u2065', '\u206a', '\u200a', '\u200c', '\u200d', '\u2010'])('takes the characters beside them, and the joiners real languages need, %j', (character) => {
    const manifest = manifestOf({ set: { 'jira.statuses.Done.name': `Do${character}ne` } })
    expect([readJiraMapping(manifest).ok, shell(write(manifest), '').status, schemaTakes(manifest.workflow.jira)]).toEqual([true, 0, true])
  })

  it.each([
    [255, true],
    [256, false]
  ])('takes a name of %i characters: %s', (length, taken) => {
    // An emoji is one character for all three readers
    const manifest = manifestOf({ set: { 'jira.statuses.Done.name': '🚧'.repeat(length) } })
    expect([readJiraMapping(manifest).ok, shell(write(manifest), '').status === 0, schemaTakes(manifest.workflow.jira)]).toEqual([taken, taken, taken])
  })
})

describe('a workflow the CLI can write', () => {
  it.each(Object.entries(WORKFLOW_PRESETS))('can be mapped whole: %s', (_name, { statuses, issueTypes }) => {
    const entries = (names: { name: string }[], first: number) => Object.fromEntries(names.map(({ name }, index) => [name, { id: String(first + index) }]))
    const manifest = manifestOf({ set: { statuses, issueTypes, 'jira.statuses': entries(statuses, 20001), 'jira.types': entries(issueTypes, 30001) } })
    expect(readJiraMapping(manifest)).toMatchObject({ ok: true, mapping: { unmappedTypes: [] } })
    expect(shell(write(manifest), '')).toMatchObject({ status: 0, stderr: '' })
    expect(schemaTakes(manifest.workflow.jira)).toBe(true)
  })

  it.each(Object.entries(WORKFLOW_PRESETS))('holds with one Jira type for every type but the Epic, and no spike: %s', (_name, { issueTypes }) => {
    const types = Object.fromEntries(['sf-epic', 'sf-story', 'sf-task', 'sf-issue'].map((name) => [name, { id: name === 'sf-epic' ? '10010' : '10011' }]))
    const manifest = manifestOf({ set: { issueTypes, 'jira.types': types } })
    expect(readJiraMapping(manifest)).toMatchObject({ ok: true, mapping: { unmappedTypes: ['sf-spike'] } })
    expect(shell(write(manifest), '')).toMatchObject({ status: 0, stderr: '' })
  })
})

const schema = JSON.parse(readFileSync(path.join(ROOT, 'schemas/saasfoundry-manifest.schema.json'), 'utf8')) as { definitions: Record<string, object> }
const validateBlock = new Ajv({ strict: false }).compile({ definitions: schema.definitions, $ref: '#/definitions/jiraMapping' })
const schemaTakes = (block: unknown): boolean => validateBlock(block) as boolean

describe('the schema', () => {
  it.each(rows.filter(([, row]) => row.schema !== 'skip'))('takes the block as the readers do, but for what it cannot say: %s', (_name, row) => {
    expect(schemaTakes(manifestOf(row).workflow.jira)).toBe(row.schema !== 'refuses')
  })

  it('refuses every fault of the shape, and only leaves the content to the readers', () => {
    const left = new Set(cases.filter((row) => row.refused && row.schema !== 'refuses').flatMap((row) => row.refused))
    expect([...left].sort()).toEqual(['epic-shared', 'spike-shared', 'status-shared', 'status-unknown', 'status-unmapped', 'subtask-shared', 'tool', 'type-case'])
  })
})

describe('a manifest that cannot be read', () => {
  it.each([
    ['empty', ''],
    ['not JSON', '{'],
    ['not an object', '[]'],
    ['two documents', '{}{}'],
    ['a workflow that is not an object', '{"workflow":"jira"}'],
    ['a workflow false', '{"workflow":false}']
  ])('is refused by the shell: %s', (_name, content) => {
    const result = shell(write(content), 'echo loaded')
    expect(result).toMatchObject({ status: 2, stdout: '' })
    expect(result.stderr).toContain('.saasfoundry.json could not be read as a manifest')
  })

  it('is refused by TypeScript in the same words, and a null workflow is an absent mapping for both', () => {
    for (const manifest of [undefined, [], { workflow: 'jira' }, { workflow: false }]) {
      const read = readJiraMapping(manifest)
      if (read.ok) throw new Error('accepted')
      expect(shell(write(JSON.stringify(manifest ?? null)), '').stderr).toBe(printed(read.faults))
    }
    expect(readJiraMapping({ workflow: null })).toEqual({ ok: true })
    expect(shell(write({ workflow: null }), 'printf %s "$JIRA_MAPPING_STATE"').stdout).toBe('absent')
  })

  it('is refused when it is a link to nothing, and is an absent mapping when it is not there', () => {
    const link = path.join(dir, 'dangling.json')
    symlinkSync(path.join(dir, 'gone.json'), link)
    expect(shell(link, 'echo loaded')).toMatchObject({ status: 2, stdout: '' })
    expect(shell(path.join(dir, 'nowhere.json'), 'printf %s "$JIRA_MAPPING_STATE"')).toMatchObject({ status: 0, stdout: 'absent' })
  })
})

describe('the shell helpers', () => {
  const good = (): string => write(manifestOf({}))

  it('gives the id of a status, its case ignored, and the status of an id', () => {
    expect(shell(good(), 'jira_status_id "in PROGRESS"; jira_logical_status 10003; jira_type_id sf-story')).toEqual({ status: 0, stdout: '10002\nDone\n10011\n', stderr: '' })
  })

  it('refuses a status the workflow does not have, and gives nothing for an id that stands for none', () => {
    expect(shell(good(), 'jira_status_id Ready')).toMatchObject({ status: 2, stdout: '' })
    expect(shell(good(), 'jira_logical_status 10099')).toEqual({ status: 1, stdout: '', stderr: '' })
  })

  it('exits 2 for a type with no entry, and says what to add (AC-5)', () => {
    expect(shell(good(), 'jira_type_id sf-spike')).toEqual({
      status: 2,
      stdout: '',
      stderr: 'sf-spike is not mapped. Add "sf-spike": { "id": "<Jira type id>" } to workflow.jira.types of .saasfoundry.json, then run jira-cli.sh verify.\n'
    })
  })

  it.each(['\u001b[31mcanary', 'ATATT3xFf-canary', 'canary.example.com', 'canary-0123456789-0123456789-0123456789'])('does not repeat a type that is no name: %j', (name) => {
    const result = shell(good(), 'jira_type_id "$1"', [name])
    expect(result).toMatchObject({ status: 2, stdout: '' })
    expect(result.stderr).not.toContain('canary')
  })

  it.each(['jira_status_id Done', 'jira_logical_status 10003', 'jira_type_id sf-epic'])('has no answer without a mapping: %s', (call) => {
    const result = shell(write({ workflow: { tool: 'jira' } }), call)
    expect(result).toMatchObject({ status: 2, stdout: '' })
    expect(result.stderr).toContain('No Jira mapping')
  })
})

describe('sf workflow validate', () => {
  const issues = (row: Pick<Case, 'set'>) => {
    const manifest = manifestOf(row)
    Object.assign(manifest.workflow, { workingBranch: 'develop', prTargetBranch: 'develop', ticketKey: { style: 'key', projectKey: 'PROJ' }, template: 'SaaSFoundry Solo' })
    return workflowConfigIssues(manifest as unknown as SaaSFoundryManifest).filter(({ issue }) => issue.includes('workflow.jira'))
  }

  it('says nothing of a mapping that holds, or of a declared type with no entry', () => {
    expect(issues({})).toEqual([])
    expect(issues({ set: { issueTypes: [{ name: 'sf-spike' }] } })).toEqual([])
  })

  it('names each fault', () => {
    const row = cases.find(({ name }) => name === 'every fault of the content at once') as Case
    const read = readJiraMapping(manifestOf(row))
    if (read.ok) throw new Error('accepted')
    expect(issues(row)).toEqual(read.faults.map(({ issue, remediation }) => ({ issue, remediation })))
  })

  it('reports a Jira project with no mapping, and no other project', () => {
    expect(issues({ set: { jira: '$absent' } })).toEqual([{ issue: 'No Jira mapping (workflow.jira is missing)', remediation: 'Jira cannot be used yet: this CLI cannot set up a Jira project.' }])
    expect(issues({ set: { jira: '$absent', tool: 'github-projects' } })).toEqual([])
  })
})
