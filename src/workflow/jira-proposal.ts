/**
 * What to ask to map a workflow to a Jira project (#1577), from what `jira-cli.sh describe` read. Pure: `walkMapping` goes through the questions in order, and
 * its caller answers each one, a person on a terminal or the proposal itself when nobody can be asked.
 *
 * Each question lists only what `jira-cli.sh verify` can accept: a type of the right level, a status that every mapped type has, in the right category, and that
 * nothing else took. One entry may be proposed. It comes from the mapping of the manifest, from the only possible choice, from the start status, or from a name
 * equal to the logical one, or to the one Jira gives a type in French. A proposal is never an answer: a name is compared here and nowhere else, and whoever is
 * asked confirms the id.
 */
import type { WorkflowConfig } from '../types'
import { isJiraLabel, JIRA_REQUIRED_TYPES } from './jira-mapping'

export type JiraMappingBlock = NonNullable<WorkflowConfig['jira']>

type Category = 'TODO' | 'IN_PROGRESS' | 'DONE'

/** The answer of `jira-cli.sh describe`. A name that looks like a site, an email or a token is null in it. */
export interface JiraProject {
  project: string
  archived: boolean
  types: { id: string; level: number; translatedName: string | null }[]
  workflows: { typeIds: string[]; initialStatusId: string | null; statuses: { id: string; name: string | null; category: Category }[] }[]
}

export interface JiraChoice {
  id: string
  label: string
}

export interface JiraQuestion {
  part: 'type' | 'status'
  /** The logical name, or `subtaskType`. */
  logical: string
  /** What a type is for, in a few words, when the workflow says it. */
  purpose?: string
  choices: JiraChoice[]
  /** One of `choices`, never taken without an answer. */
  proposed?: string
  /** Whether only a French name gives the proposal: a person confirms it, even where an English one needs nobody (`--create-project`). */
  byFrenchName?: boolean
  /** Whether the proposal is the id the manifest already has. */
  held: boolean
  /** A type that may stay without a Jira one. */
  optional: boolean
  /** What an entry has to be, for a question that has none left. */
  expected: string
}

export interface JiraAnswer extends JiraQuestion {
  id?: string
}

const CATEGORY_NAMES: Record<Category, string> = { TODO: 'to do', IN_PROGRESS: 'in progress', DONE: 'done' }
/** The names Jira gives in English to what the workflow calls otherwise. */
const TYPE_NAMES: Record<string, string[]> = { 'sf-issue': ['issue', 'bug'], subtaskType: ['sub-task', 'subtask'] }
/** The names Jira gives in French, where they are not the English ones. Any other language gets no proposal from a name. */
const FRENCH_TYPE_NAMES: Record<string, string[]> = { 'sf-epic': ['épopée'], 'sf-story': ['récit'], 'sf-task': ['tâche'], 'sf-issue': ['bogue'], subtaskType: ['sous-tâche'] }

/** Without its case, and with each accent written in one way: Unicode has two. */
const fold = (name: string): string => name.normalize('NFC').toLowerCase()
const sameName = (one: string, other: string): boolean => fold(one) === fold(other)
const onlyOne = <T>(items: T[]): T | undefined => (items.length === 1 ? items[0] : undefined)

/** The id the current block gives to a name. The block is whatever the manifest holds: it may not hold, and is only a source of proposals. */
function currentId(block: unknown, part: 'statuses' | 'types', logical: string): string | undefined {
  const entries = (block as Record<string, unknown> | undefined)?.[part]
  if (typeof entries !== 'object' || entries === null) return undefined
  const entry = Object.entries(entries).find(([name]) => sameName(name, logical))?.[1] as { id?: unknown } | null | undefined
  return typeof entry?.id === 'string' ? entry.id : undefined
}

/** The position of Done as `verify` finds it: the status of that name, else the last one. */
function doneIndexOf(statuses: string[]): number {
  const named = statuses.findIndex((name) => fold(name).trim() === 'done')
  return named === -1 ? statuses.length - 1 : named
}

export interface WalkInput {
  project: JiraProject
  /** The statuses of the workflow, in order, and its declared issue types. */
  statuses: string[]
  issueTypes: string[]
  /** What a type is for, ready to be shown. */
  purposeOf?: (type: string) => string | undefined
  /** `workflow.jira` as the manifest has it, when it is a mapping of this same project. */
  current?: unknown
  /** The id to take, or undefined for none. */
  answer: (question: JiraQuestion) => string | undefined | Promise<string | undefined>
}

/** Every question, with its answer. One with no choice goes through `answer` too, which can stop there. */
export async function walkMapping({ project, statuses, issueTypes, purposeOf, current, answer }: WalkInput): Promise<JiraAnswer[]> {
  const answers: JiraAnswer[] = []
  const ask = async (question: JiraQuestion): Promise<string | undefined> => {
    const id = await answer(question)
    answers.push({ ...question, id })
    return id
  }
  const typeChoices = (types: JiraProject['types']): JiraChoice[] => types.map(({ id, translatedName }) => ({ id, label: translatedName === null ? id : `"${translatedName}" (${id})` }))

  const askType = async (logical: string, level: number, taken: Set<string>, optional = false): Promise<string | undefined> => {
    const types = project.types.filter((type) => type.level === level && !taken.has(type.id))
    const french = FRENCH_TYPE_NAMES[logical] ?? []
    const isNamed = (names: string[], { translatedName }: JiraProject['types'][number]): boolean => translatedName !== null && names.some((name) => sameName(name, translatedName))
    // Both languages together: "Task" beside "Tâche" does not tell which one it is
    const named = onlyOne(types.filter((type) => isNamed([...(TYPE_NAMES[logical] ?? [logical.replace(/^sf-/, '')]), ...french], type)))
    const held = logical === 'subtaskType' ? (current as Partial<JiraMappingBlock> | undefined)?.subtaskType?.id : currentId(current, 'types', logical)
    // A spike shares its type with none, so the only type left is no hint that it is the one of spikes
    const settled = types.find(({ id }) => id === held) ?? (optional ? undefined : onlyOne(types))
    const proposed = settled ?? named
    return ask({
      part: 'type',
      logical,
      purpose: purposeOf?.(logical),
      choices: typeChoices(types),
      proposed: proposed?.id,
      byFrenchName: settled === undefined && named !== undefined && isNamed(french, named),
      held: proposed !== undefined && proposed.id === held,
      optional,
      expected: `an issue type at level ${level}`
    })
  }

  const isSpike = (name: string): boolean => sameName(name, 'sf-spike')
  const others = [...new Set(issueTypes)].filter((name) => !(JIRA_REQUIRED_TYPES as readonly string[]).includes(name) && !isSpike(name))
  const mapped: (string | undefined)[] = [await askType('sf-epic', 1, new Set())]
  const shared = new Set<string>()
  for (const [index, logical] of [...JIRA_REQUIRED_TYPES.filter((name) => name !== 'sf-epic'), ...others].entries()) {
    const id = await askType(logical, 0, new Set(), index >= JIRA_REQUIRED_TYPES.length - 1)
    if (id !== undefined) shared.add(id)
  }
  mapped.push(...shared)
  // Last, so that it is offered only what no other type uses
  for (const logical of new Set(issueTypes.filter(isSpike))) mapped.push(await askType(logical, 0, shared, true))
  mapped.push(await askType('subtaskType', -1, new Set()))

  const known = mapped.filter((id) => id !== undefined)
  const flows = project.workflows.filter(({ typeIds }) => known.length === 0 || typeIds.some((id) => known.includes(id)))
  const common = (flows[0]?.statuses ?? []).filter(({ id }) => flows.every((flow) => flow.statuses.some((status) => status.id === id)))
  const starts = [...new Set(flows.map(({ initialStatusId }) => initialStatusId))]
  const done = doneIndexOf(statuses)
  const taken = new Set<string>()
  for (const [index, logical] of statuses.entries()) {
    const fits = (category: Category): boolean => (index === done ? category === 'DONE' : index > done || category !== 'DONE')
    const free = common.filter(({ id, category }) => fits(category) && !taken.has(id))
    const held = currentId(current, 'statuses', logical)
    const natural = index === 0 ? free.find(({ id }) => starts.length === 1 && id === starts[0]) : index === done ? onlyOne(free) : undefined
    const proposed = free.find(({ id }) => id === held) ?? natural ?? onlyOne(free.filter(({ name }) => name !== null && sameName(name, logical)))
    const where = index === done ? ' of the Done category' : index < done ? ' outside the Done category' : ''
    const id = await ask({
      part: 'status',
      logical,
      choices: free.map((status) => ({ id: status.id, label: `${status.name === null ? status.id : `"${status.name}" (${status.id})`}, ${CATEGORY_NAMES[status.category]}` })),
      proposed: proposed?.id,
      held: proposed !== undefined && proposed.id === held,
      optional: false,
      expected: `a status${where} that every mapped issue type has in its workflow, and that no other status took`
    })
    if (id !== undefined) taken.add(id)
  }
  return answers
}

/** The questions that need an answer and have none. */
export function unanswered(answers: JiraAnswer[]): JiraAnswer[] {
  return answers.filter(({ id, optional }) => id === undefined && !optional)
}

/** The `workflow.jira` block of the answers, with the untranslated name of each status. A missing id is left empty, which no reader accepts. */
export function mappingOf(answers: JiraAnswer[], project: JiraProject): JiraMappingBlock {
  const names = new Map(project.workflows.flatMap(({ statuses }) => statuses.map(({ id, name }) => [id, name])))
  const block: JiraMappingBlock = { statuses: {}, types: {}, subtaskType: { id: '' } }
  for (const { part, logical, id, optional } of answers) {
    if (id === undefined && optional) continue
    const entry = { id: id ?? '' }
    if (part === 'status') {
      const name = names.get(entry.id)
      block.statuses[logical] = isJiraLabel(name) ? { ...entry, name } : entry
    } else if (logical === 'subtaskType') block.subtaskType = entry
    else block.types[logical] = entry
  }
  return block
}
