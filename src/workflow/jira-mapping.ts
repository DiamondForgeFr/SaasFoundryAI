/**
 * The Jira mapping (#1577): which Jira status and which Jira issue type stand for each logical one of the workflow (`workflow.jira` of the manifest).
 * Ids decide. A `name` is there for the reader of the manifest, and no code compares it.
 *
 * The Jira adapter holds the same reader in `sf-tool-jira/lib/mapping.sh`; `jira-mapping.conformance.spec.ts` runs one table of cases through both, and
 * asks for the same words. A value of the block is never part of a message: a site, an email or a token pasted there must not reach a terminal.
 */
import { workflowStatusNames } from '../status/render'
import type { WorkflowConfig } from '../types'

export type JiraMappingFaultCode =
  | 'unreadable'
  | 'tool'
  | 'shape'
  | 'unknown-key'
  | 'id'
  | 'name'
  | 'status-unmapped'
  | 'status-unknown'
  | 'status-shared'
  | 'type-required'
  | 'epic-shared'
  | 'subtask-shared'

export interface JiraMappingFault {
  code: JiraMappingFaultCode
  issue: string
  remediation: string
}

/** The mapping as the commands use it: the statuses in the order of the workflow, under the names the workflow declares. */
export interface JiraMapping {
  statuses: { logical: string; id: string }[]
  types: { logical: string; id: string }[]
  subtaskType: string
  /** The types of `workflow.issueTypes` with no entry, other than the required ones: a warning, not a fault. */
  unmappedTypes: string[]
}

/** `mapping` is absent when the manifest holds no `workflow.jira`, which is not a fault of the block. */
export type JiraMappingRead = { ok: true; mapping?: JiraMapping } | { ok: false; faults: JiraMappingFault[] }

export const JIRA_REQUIRED_TYPES = ['sf-epic', 'sf-story', 'sf-task', 'sf-issue'] as const

const PARTS = ['statuses', 'types', 'subtaskType'] as const
const ID = /^[1-9][0-9]*$/
const LABEL_MAX_LENGTH = 255

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A name the block may hold, as a key or as a `name`: no control character, and nothing that looks like a site, a URL or an email. */
export function isJiraLabel(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || [...value].length > LABEL_MAX_LENGTH) return false

  return !/[\u0000-\u001f\u007f-\u009f]|:\/\/|@|\.atlassian\.net/.test(value)
}

/** A name of the manifest in a message, unless it is one the block may not hold. */
const shown = (name: string): string => (isJiraLabel(name) ? `"${name}"` : '(a name that is not shown)')
const list = (names: string[]): string => names.map(shown).join(', ')
const owns = (entries: object, name: string): boolean => Object.prototype.hasOwnProperty.call(entries, name)
/** ASCII case only, as the workflow scripts compare a status (`ascii_downcase`). */
const fold = (name: string): string => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

function entryFaults(path: string, entry: unknown, keys: readonly string[]): JiraMappingFault[] {
  const expected = keys.includes('name') ? 'Write {"id":"10001"}, with an optional "name".' : 'Write {"id":"10001"}.'
  if (!isRecord(entry)) return [{ code: 'shape', issue: `${path} is missing or is not an object`, remediation: expected }]
  const faults: JiraMappingFault[] = []
  for (const key of Object.keys(entry).filter((candidate) => !keys.includes(candidate))) {
    faults.push({ code: 'unknown-key', issue: `${path} holds ${shown(key)}, which is not part of the mapping`, remediation: `Remove it. ${expected}` })
  }
  if (typeof entry.id !== 'string' || !ID.test(entry.id)) {
    faults.push({ code: 'id', issue: `${path}.id is not a Jira id`, remediation: 'Write the numeric id as a string, for example "10001", and never a name.' })
  }
  if (keys.includes('name') && entry.name !== undefined && !isJiraLabel(entry.name)) {
    faults.push({
      code: 'name',
      issue: `${path}.name is not a name the manifest may hold`,
      remediation: 'Remove it: it is optional. It takes 1 to 255 characters, with no control character, URL, site or @.'
    })
  }
  return faults
}

function structureFaults(jira: unknown): JiraMappingFault[] {
  if (!isRecord(jira)) return [{ code: 'shape', issue: 'workflow.jira is not an object', remediation: 'Write the statuses, types and subtaskType of the mapping, or remove the block.' }]
  const faults: JiraMappingFault[] = []
  for (const key of Object.keys(jira).filter((candidate) => !(PARTS as readonly string[]).includes(candidate))) {
    faults.push({
      code: 'unknown-key',
      issue: `workflow.jira holds ${shown(key)}, which is not part of the mapping`,
      remediation: 'Remove it: the block holds statuses, types and subtaskType, and no site, account or token.'
    })
  }
  for (const part of ['statuses', 'types'] as const) {
    const entries = jira[part]
    if (!isRecord(entries)) {
      faults.push({ code: 'shape', issue: `workflow.jira.${part} is missing or is not an object`, remediation: 'Write one {"id":"10001"} for each name.' })
      continue
    }
    for (const [key, entry] of Object.entries(entries)) {
      if (!isJiraLabel(key)) {
        faults.push({
          code: 'unknown-key',
          issue: `workflow.jira.${part} holds a key that is not a name`,
          remediation: 'Remove it. A name takes 1 to 255 characters, with no control character, URL, site or @.'
        })
      } else {
        faults.push(...entryFaults(`workflow.jira.${part}["${key}"]`, entry, part === 'statuses' ? ['id', 'name'] : ['id']))
      }
    }
  }
  faults.push(...entryFaults('workflow.jira.subtaskType', jira.subtaskType, ['id']))
  return faults
}

type Entries = Record<string, { id: string }>

function statusFaults(statuses: Entries, declared: string[]): JiraMappingFault[] {
  const faults: JiraMappingFault[] = []
  if (declared.length === 0) {
    faults.push({
      code: 'status-unmapped',
      issue: 'workflow.statuses declares no status, so none can be mapped',
      remediation: 'Apply a workflow template with `sf workflow use <template>`.'
    })
  }
  const keys = Object.keys(statuses)
  const unmapped = declared.filter((name) => !keys.some((key) => fold(key) === fold(name)))
  if (unmapped.length > 0) {
    faults.push({
      code: 'status-unmapped',
      issue: `workflow.jira.statuses has no entry for ${list(unmapped)}`,
      remediation: 'Add one {"id":"10001"} for each of them, with the id of its Jira status.'
    })
  }
  // A second key for one status, by case, is unknown too: which of the two holds could not be told
  const unknown = keys.filter((key, index) => !declared.some((name) => fold(name) === fold(key)) || keys.findIndex((other) => fold(other) === fold(key)) !== index)
  if (unknown.length > 0) {
    faults.push({
      code: 'status-unknown',
      issue: `workflow.jira.statuses holds ${list(unknown)}, which the workflow does not declare, or declares under another entry`,
      remediation: 'Remove it, or write the name as workflow.statuses has it.'
    })
  }
  for (const id of new Set(Object.values(statuses).map((entry) => entry.id))) {
    const sharing = keys.filter((key) => statuses[key].id === id)
    if (sharing.length > 1) {
      faults.push({
        code: 'status-shared',
        issue: `workflow.jira.statuses gives the id ${id} to ${list(sharing)}`,
        remediation: 'Give each status its own Jira status: a move between two of them would change nothing.'
      })
    }
  }
  return faults
}

function typeFaults(types: Entries, subtaskType: string): JiraMappingFault[] {
  const faults: JiraMappingFault[] = []
  const missing = JIRA_REQUIRED_TYPES.filter((name) => !owns(types, name))
  if (missing.length > 0) {
    faults.push({ code: 'type-required', issue: `workflow.jira.types has no entry for ${list(missing)}`, remediation: 'Add one {"id":"10001"} for each of them, with the id of its Jira issue type.' })
  }
  const others = Object.keys(types).filter((name) => name !== 'sf-epic')
  const epic = owns(types, 'sf-epic') ? types['sf-epic'].id : undefined
  const onEpic = others.filter((name) => types[name].id === epic)
  if (onEpic.length > 0 || subtaskType === epic) {
    faults.push({
      code: 'epic-shared',
      issue: `workflow.jira gives the id ${epic} to "sf-epic" and to ${[...onEpic.map(shown), ...(subtaskType === epic ? ['subtaskType'] : [])].join(', ')}`,
      remediation: 'Give sf-epic an issue type of its own: an Epic is one level above the others in Jira.'
    })
  }
  const onSubtask = others.filter((name) => types[name].id === subtaskType)
  if (onSubtask.length > 0) {
    faults.push({
      code: 'subtask-shared',
      issue: `workflow.jira gives the id ${subtaskType} to subtaskType and to ${list(onSubtask)}`,
      remediation: 'Give subtaskType the sub-task type of the project, which no other type may use.'
    })
  }
  return faults
}

/**
 * The mapping of a parsed manifest, or every fault it holds. The faults of the shape come first and alone: until an entry can be read, what it covers
 * cannot be told.
 */
export function readJiraMapping(manifest: unknown): JiraMappingRead {
  const workflow = isRecord(manifest) ? (manifest.workflow ?? {}) : undefined
  if (!isRecord(workflow)) {
    return {
      ok: false,
      faults: [{ code: 'unreadable', issue: '.saasfoundry.json could not be read as a manifest', remediation: 'Fix the manifest, or run `sf status` to see what is wrong with it.' }]
    }
  }
  if (workflow.jira === undefined) return { ok: true }
  if (workflow.tool !== 'jira') {
    return {
      ok: false,
      faults: [
        {
          code: 'tool',
          issue: 'workflow.jira is set and workflow.tool is not "jira", so the mapping is not used',
          remediation: 'Remove workflow.jira, or set workflow.tool to jira with `sf workflow use <template>`.'
        }
      ]
    }
  }
  const structure = structureFaults(workflow.jira)
  if (structure.length > 0) return { ok: false, faults: structure }

  const { statuses, types, subtaskType } = workflow.jira as { statuses: Entries; types: Entries; subtaskType: { id: string } }
  const names = workflowStatusNames(workflow as unknown as WorkflowConfig)
  const declared = names.filter((name, index) => names.findIndex((other) => fold(other) === fold(name)) === index)
  const faults = [...statusFaults(statuses, declared), ...typeFaults(types, subtaskType.id)]
  if (faults.length > 0) return { ok: false, faults }

  const entryOf = (name: string): string => Object.entries(statuses).find(([key]) => fold(key) === fold(name))?.[1].id ?? ''
  // The types of a manifest have the shape of its statuses: a name, alone or in an object
  const issueTypes = workflowStatusNames({ statuses: workflow.issueTypes } as unknown as WorkflowConfig)
  return {
    ok: true,
    mapping: {
      statuses: declared.map((logical) => ({ logical, id: entryOf(logical) })),
      types: Object.entries(types).map(([logical, { id }]) => ({ logical, id })),
      subtaskType: subtaskType.id,
      unmappedTypes: [...new Set(issueTypes)].filter((name) => !owns(types, name))
    }
  }
}
