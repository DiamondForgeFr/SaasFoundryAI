import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, realpath, rm } from 'fs/promises'
import { createServer, type Server } from 'http'
import { AddressInfo } from 'net'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { execFileSync } from './bounded-child'
import { hermeticPath } from './hermetic-path'

/**
 * A Jira Cloud project for the specs of the Jira adapter (#1577, #1578). `curl` is a stub that answers the reads of the project from files. What has no file,
 * the issues first, goes through the real curl to a server of this process, which answers from the site object: a write a spec allows changes that object,
 * and the next read sees it. A write that is not in `writes` fails the run, so none is made unseen. Nothing leaves the machine.
 *
 * The shapes are the ones read on a real sandbox for a team-managed project (no `archived`, no `conditions` key, empty `links` on a GLOBAL transition, no
 * `fixVersions` on the screens while Releases is off), and Atlassian's OpenAPI document for a company-managed one, which was not read live.
 * Every display name is French and every `rawName` is unlike the logical name it stands for: a comparison by name breaks every test.
 */
const execFileP = promisify(execFile)
const ADAPTER = path.resolve(__dirname, '../../../scaffolds/skills-templates/tools/jira')

const SITE = 'placeholder-site.atlassian.net'
const EMAIL = 'dev@example.com'
const TOKEN = 'dummy-token-not-a-secret'
const CLOUD = '00000000-0000-4000-8000-000000000000'
export const CLASSIC = { ATLASSIAN_SITE: SITE, ATLASSIAN_EMAIL: EMAIL, ATLASSIAN_API_TOKEN: TOKEN }
export const SCOPED = { ...CLASSIC, ATLASSIAN_CLOUD_ID: CLOUD }

/** The account with administration rights, which only sets a project up (#1581). `answers` may name it: `setup GET …`. */
const SETUP_EMAIL = 'admin@example.com'
const SETUP_TOKEN = 'dummy-setup-token-not-a-secret'
export const SETUP_CLASSIC = { ATLASSIAN_SITE: SITE, ATLASSIAN_EMAIL: SETUP_EMAIL, ATLASSIAN_API_TOKEN: SETUP_TOKEN }
export const SETUP_SCOPED = { ...SETUP_CLASSIC, ATLASSIAN_CLOUD_ID: CLOUD }

/** What every answer holds beside the promised fields, and no command may print. */
const PERSONAL = {
  self: `https://${SITE}/rest/api/3/x`,
  emailAddress: EMAIL,
  displayName: 'Dummy Person',
  accountId: 'dummy-account-id',
  lead: { displayName: 'Dummy Person', accountId: 'dummy-account-id' },
  errorMessages: ['Message localise']
}
const PRIVATE = [TOKEN, EMAIL, SETUP_TOKEN, SETUP_EMAIL, 'dummy-setup-id', 'placeholder-site', CLOUD, 'Dummy Person', 'dummy-account-id', 'Message localise']

/** Somebody as Jira gives them. No spec may read their account in what a command prints. */
const personOf = (who: SitePerson | null | undefined): unknown =>
  who === null ? null : who === undefined ? { ...PERSONAL, accountType: 'atlassian' } : { ...PERSONAL, accountId: `dummy-account-id-${who}`, accountType: who }
const NOW = '2026-12-26T10:00:00.000+0100'

export type Kind = 'team-managed' | 'company-managed'
export type Preset = 'solo' | 'team'

export interface SiteTransition {
  type: 'INITIAL' | 'GLOBAL' | 'DIRECTED'
  to: string
  from?: string[]
  validators?: unknown[]
  conditions?: unknown
  transitionScreen?: unknown
  /** Its id, when not its place in the list. */
  id?: string
  /** What Jira answers on an issue, when not a transition with no screen: `hasScreen`, `fields`, `isAvailable`. */
  onIssue?: Record<string, unknown>
}
export interface SiteField {
  fieldId: string
  required: boolean
  hasDefaultValue: boolean
}
/** A version of the project, which is a milestone of the workflow. */
export interface SiteVersion {
  id: string
  archived: boolean
  released?: boolean
  name?: string
  /** YYYY-MM-DD. Left out of the answers without one, as the description. */
  releaseDate?: string
  description?: string
}
export interface SiteIssue {
  /** Made from its key without one. */
  id?: string
  summary: string
  /** The ids of its status and of its type. */
  status: string
  type: string
  labels: string[]
  /** The key of another issue of the site. A sub-task may have none, as in Jira. */
  parent?: string
  project?: string
  /** The ids of its versions. An archived one can stay beside another: Jira does not take it away. */
  fixVersions?: string[]
  properties: Record<string, unknown>
  /** The fields Jira fails to load. */
  failing?: string[]
  /** An ADF document, null for none. */
  description?: unknown
  /** Who created it: the account of the token without one, null for nobody. */
  creator?: SitePerson | null
  /** As Jira writes a date, with the offset of the account. */
  created?: string
  updated?: string
  /** The oldest first. */
  comments?: SiteComment[]
}
/** Somebody else than the account of the token, by the kind of its account: a person of the site, an app, or a customer of a service desk. */
export type SitePerson = 'atlassian' | 'app' | 'customer'
export interface SiteComment {
  id: string
  /** An ADF document. */
  body: unknown
  /** Who wrote it, and who edited it last: the account of the token without one, null for nobody. */
  author?: SitePerson | null
  updateAuthor?: SitePerson | null
}
/** A status (with a header or a body), a 200 with this body, or a 200 with this text as it is: an empty, cut or doubled body, or a page. */
export type SiteAnswer = number | { body: unknown; status?: number; headers?: Record<string, string> } | { raw: string }
/**
 * What happens to one call instead of a good answer. `applied` says whether Jira did what it was asked first. 'lost' cuts the connection; a signal ends the
 * script at that moment, while it waits.
 */
export interface SiteEvent {
  applied?: boolean
  gives: SiteAnswer | 'lost' | NodeJS.Signals
}
/** The body of a search, as the adapter sent it. */
export interface SearchBody {
  jql: string
  fields: string[]
  maxResults?: number
  nextPageToken?: string
  reconcileIssues?: number[]
  /** The names of the properties each issue is given with. */
  properties?: string[]
}
export interface Site {
  /** By key. */
  issues: Record<string, SiteIssue>
  /** What the search index still holds of an issue, when it is late: older values, or null for an issue it does not know. */
  indexed: Record<string, Partial<SiteIssue> | null>
  /** The most issues one page of a search holds, whatever is asked. */
  searchPageSize: number
  /** Called for each page of a search: it can change the site before it answers, or answer something else. */
  onSearch?: (page: { asked: SearchBody | undefined; answer: () => SiteAnswer; site: Site }) => SiteAnswer
  /** Old key to new key, for an issue moved between projects: Jira answers both. */
  moved: Record<string, string>
  /** `software` without one. */
  projectType?: string
  /** The most comments one page holds, whatever is asked. */
  commentPageSize?: number
  /** Called before each request on an issue, from 1 in each run: it may change the site, as another person would, or say what happens to the call. */
  before?: (call: number, site: Site, request: string) => SiteEvent | void
  /** The writes a spec allows, by `<METHOD> <path>`: each changes the site, and gives the answer. One that throws fails the run. */
  writes: Record<string, (body: unknown, site: Site) => SiteAnswer>
  kind: Kind
  archived?: boolean
  versions: SiteVersion[]
  /** What Jira counts in a version, by its id, when that is not what the site holds: late, or with a ticket the account cannot see. */
  counted?: Record<string, number>
  /** The most versions one page holds, whatever is asked. */
  versionPageSize?: number
  projectProperties?: Record<string, unknown>
  types: { id: string; name?: string; level: number; workflow: string; fields: SiteField[] }[]
  /** `name` is what a French user sees. */
  statuses: { id: string; name: string; rawName?: string; category: string }[]
  /** `project` and `types` say for which project and types Jira gives it, when it is not this project and the types that name it. */
  workflows: Record<string, { statuses: string[]; transitions: SiteTransition[]; project?: string; types?: string[] }>
  /** The types of each preview call, in order: each is then answered for its own types only. Otherwise every call gets the whole answer. */
  previewCalls?: string[][]
  permissions: Record<string, boolean>
  releases: string
  boards: { id: number; columns: string[][] }[]
  /** The keys and the names no new project can take. */
  taken?: { keys?: string[]; names?: string[] }
  /** Answers to give instead, by the start of `<METHOD> <path>`: a status, or a 200 with this body. */
  answers: Record<string, SiteAnswer>
  /** The most fields one page of a create screen holds, whatever is asked. */
  pageSize: number
  /**
   * A site whose project is made during the run (#1581, `jira-new-project.ts`): it answers every call but the ones about the accounts, writes included, and
   * none comes from a file. One that throws fails the run, as a write no spec allows.
   */
  live?: (request: LiveRequest) => SiteAnswer
}
export interface LiveRequest {
  method: string
  url: URL
  body: unknown
}

const STATUSES = {
  backlog: { id: '10001', name: 'À faire', rawName: 'Wishes', category: 'TODO' },
  ready: { id: '10002', name: 'Prêt', rawName: 'Picked', category: 'TODO' },
  progress: { id: '10003', name: 'En cours', rawName: 'Doing', category: 'IN_PROGRESS' },
  ai: { id: '10004', name: 'Essai IA', rawName: 'Checking', category: 'IN_PROGRESS' },
  human: { id: '10005', name: 'Essai humain', rawName: 'Accepting', category: 'IN_PROGRESS' },
  review: { id: '10006', name: 'En revue', rawName: 'Reading', category: 'IN_PROGRESS' },
  done: { id: '10007', name: 'Terminé', rawName: 'Closed', category: 'DONE' }
}
export const FRENCH_NAMES = Object.values(STATUSES).map(({ name }) => name)

const LOGICAL: Record<Preset, [string, keyof typeof STATUSES][]> = {
  solo: [
    ['Backlog', 'backlog'],
    ['In Progress', 'progress'],
    ['AI Testing', 'ai'],
    ['In Review', 'review'],
    ['Done', 'done']
  ],
  team: [
    ['Backlog', 'backlog'],
    ['Ready', 'ready'],
    ['In Progress', 'progress'],
    ['AI Testing', 'ai'],
    ['Human Testing', 'human'],
    ['In Review', 'review'],
    ['Done', 'done']
  ]
}

/** The moves of each preset, written by hand from the plan: the company-managed site allows these and nothing else. */
export const MOVES: Record<Preset, [string, string][]> = {
  solo: [
    ['Backlog', 'In Progress'],
    ['In Progress', 'AI Testing'],
    ['AI Testing', 'In Review'],
    ['In Review', 'Done'],
    ['In Progress', 'Backlog'],
    ['AI Testing', 'Backlog'],
    ['In Review', 'Backlog'],
    ['Done', 'Backlog'],
    ['AI Testing', 'In Progress'],
    ['In Review', 'AI Testing'],
    ['In Progress', 'Done'],
    ['AI Testing', 'Done']
  ],
  team: [
    ['Backlog', 'Ready'],
    ['Ready', 'In Progress'],
    ['In Progress', 'AI Testing'],
    ['AI Testing', 'Human Testing'],
    ['Human Testing', 'In Review'],
    ['In Review', 'Done'],
    ['Ready', 'Backlog'],
    ['In Progress', 'Backlog'],
    ['AI Testing', 'Backlog'],
    ['Human Testing', 'Backlog'],
    ['In Review', 'Backlog'],
    ['Done', 'Backlog'],
    ['AI Testing', 'In Progress'],
    ['In Review', 'AI Testing'],
    ['In Progress', 'Done'],
    ['AI Testing', 'Done'],
    ['Backlog', 'In Progress'],
    ['AI Testing', 'In Review'],
    ['Human Testing', 'AI Testing'],
    ['In Review', 'Human Testing']
  ]
}

const field = (fieldId: string, required = false, hasDefaultValue = false): SiteField => ({ fieldId, required, hasDefaultValue })

const TYPES = [
  { id: '10010', level: 1 },
  { id: '10011', level: 0 },
  { id: '10012', level: 0 },
  { id: '10013', level: 0 },
  { id: '10014', level: -1 }
]

/** A project that carries the workflow: team-managed with moves from any status, company-managed with exactly the moves of the preset. */
export function siteOf(kind: Kind, preset: Preset): Site {
  const logical = LOGICAL[preset]
  const statuses = logical.map(([, key]) => ({ ...STATUSES[key] }))
  const idOf = (name: string): string => STATUSES[(logical.find(([candidate]) => candidate === name) as [string, keyof typeof STATUSES])[1]].id
  const initial: SiteTransition = { type: 'INITIAL', to: STATUSES.backlog.id }
  const targets = [...new Set(MOVES[preset].map(([, to]) => to))]
  const transitions: SiteTransition[] =
    kind === 'team-managed'
      ? statuses.map(({ id }) => ({ type: 'GLOBAL', to: id }))
      : targets.map((to) => ({ type: 'DIRECTED', to: idOf(to), from: MOVES[preset].filter(([, target]) => target === to).map(([from]) => idOf(from)) }))
  return {
    issues: {},
    indexed: {},
    searchPageSize: 100,
    moved: {},
    writes: {},
    kind,
    ...(kind === 'company-managed' ? { archived: false } : {}),
    versions: [{ id: '1', archived: false }],
    types: TYPES.map(({ id, level }) => ({
      id,
      level,
      workflow: 'main',
      fields: [
        field('summary', true),
        field('issuetype', true),
        field('project', true),
        field('reporter', true, true),
        field('description'),
        field('labels'),
        field('parent', level === -1),
        // Never on a team-managed project, which takes the field all the same (live check L3 of #1580)
        ...(kind === 'company-managed' ? [field('fixVersions')] : [])
      ]
    })),
    statuses,
    workflows: { main: { statuses: statuses.map(({ id }) => id), transitions: [initial, ...transitions] } },
    permissions: {
      BROWSE_PROJECTS: true,
      CREATE_ISSUES: true,
      EDIT_ISSUES: true,
      TRANSITION_ISSUES: true,
      ADD_COMMENTS: true,
      ADMINISTER_PROJECTS: true,
      ADMINISTER: false,
      VIEW_READONLY_WORKFLOW: true
    },
    releases: 'ENABLED',
    boards: [{ id: 7, columns: statuses.map(({ id }) => [id]) }],
    answers: {},
    pageSize: 200
  }
}

export interface Manifest {
  workflow: {
    tool: string
    ticketKey?: { style: string; projectKey?: string }
    statuses: { name: string }[]
    issueTypes: { name: string }[]
    jira?: { statuses: Record<string, { id: string; name?: string }>; types: Record<string, { id: string }>; subtaskType: { id: string } }
  }
}

export function manifestOf(preset: Preset): Manifest {
  const statuses = LOGICAL[preset]
  return {
    workflow: {
      tool: 'jira',
      ticketKey: { style: 'key', projectKey: 'PROJ' },
      statuses: statuses.map(([name]) => ({ name })),
      issueTypes: ['sf-epic', 'sf-story', 'sf-task', 'sf-issue'].map((name) => ({ name })),
      jira: {
        statuses: Object.fromEntries(statuses.map(([name, key]) => [name, { id: STATUSES[key].id }])),
        types: { 'sf-epic': { id: '10010' }, 'sf-story': { id: '10011' }, 'sf-task': { id: '10012' }, 'sf-issue': { id: '10013' } },
        subtaskType: { id: '10014' }
      }
    }
  }
}

const PROJECT_ID = '10100'
/** A page token is given with a quote and a backslash in front: a body that is not built as JSON breaks on it. */
const TOKEN_START = 'dummy-page-'
/** A reference is not the id: it only joins the parts of one answer. */
const reference = (id: string): string => `ref-${id}`

function projectAnswer(site: Site): unknown {
  return {
    ...PERSONAL,
    id: PROJECT_ID,
    key: 'PROJ',
    name: 'Projet factice',
    style: site.kind === 'team-managed' ? 'next-gen' : 'classic',
    ...(site.archived === undefined ? {} : { archived: site.archived }),
    issueTypes: site.types.map(({ id, level, name }) => ({ id, name: name ?? `Type français ${id}`, hierarchyLevel: level, subtask: level === -1 })),
    versions: site.versions.map(versionAnswer)
  }
}

const versionName = ({ id, name }: SiteVersion): string => name ?? `v0.0.${id}`
/** A version as Jira gives it, in a list or on a ticket. */
function versionAnswer(version: SiteVersion): Record<string, unknown> {
  const { id, archived, released = false, releaseDate, description } = version
  return {
    self: PERSONAL.self,
    id,
    name: versionName(version),
    archived,
    released,
    projectId: Number(PROJECT_ID),
    ...(description === undefined ? {} : { description, driver: PERSONAL.accountId }),
    ...(releaseDate === undefined ? {} : { releaseDate, userReleaseDate: '31/Dec/26' })
  }
}

/** The versions of the project and what Jira says of them (live checks L1, L4, L5 and L6 of #1580). Undefined for another address. */
function versionsPage(site: Site, { pathname, searchParams }: URL): SiteAnswer | undefined {
  const holding = (wanted: string): SiteIssue[] => Object.values(site.issues).filter(({ fixVersions = [] }) => fixVersions.includes(wanted))
  const whole = (version: SiteVersion): unknown => {
    const inCategory = (category: string): number => holding(version.id).filter(({ status }) => site.statuses.find(({ id }) => id === status)?.category === category).length
    const tally = { unmapped: 0, toDo: inCategory('TODO'), inProgress: inCategory('IN_PROGRESS'), done: inCategory('DONE') }
    return { ...versionAnswer(version), ...(searchParams.get('expand') === 'issuesstatus' ? { issuesStatusForFixVersion: tally } : {}) }
  }
  if (pathname === '/rest/api/3/project/PROJ/versions') return { body: site.versions.map(versionAnswer) }
  if (pathname === '/rest/api/3/project/PROJ/version') {
    const startAt = Number(searchParams.get('startAt'))
    const maxResults = Math.min(Number(searchParams.get('maxResults')), site.versionPageSize ?? 50)
    const total = site.versions.length
    return { body: { self: PERSONAL.self, startAt, maxResults, total, isLast: startAt + maxResults >= total, values: site.versions.slice(startAt, startAt + maxResults).map(whole) } }
  }
  const property = /^\/rest\/api\/3\/project\/PROJ\/properties\/([^/]+)$/.exec(pathname)?.[1]
  if (property !== undefined) return site.projectProperties && property in site.projectProperties ? { body: { key: property, value: site.projectProperties[property] } } : 404
  const [, asked, counts] = /^\/rest\/api\/3\/version\/(\d+)(\/relatedIssueCounts)?$/.exec(pathname) ?? []
  if (asked === undefined) return undefined
  const version = site.versions.find(({ id }) => id === asked)
  if (!version) return 404
  return {
    body: counts
      ? { self: PERSONAL.self, issuesFixedCount: site.counted?.[asked] ?? holding(asked).length, issuesAffectedCount: 0, issueCountWithCustomFieldsShowingVersion: 0, customFieldUsage: [] }
      : whole(version)
  }
}

function previewAnswer(site: Site, asked = site.types.map(({ id }) => id)): unknown {
  const team = site.kind === 'team-managed'
  const typesOf = (name: string): string[] => site.workflows[name].types ?? site.types.filter(({ id, workflow }) => workflow === name && asked.includes(id)).map(({ id }) => id)
  const given = Object.entries(site.workflows).filter(([name]) => site.previewCalls === undefined || typesOf(name).length > 0)
  const used = new Set(given.flatMap(([, { statuses }]) => statuses))
  return {
    ...PERSONAL,
    statuses: site.statuses
      .filter(({ id }) => site.previewCalls === undefined || used.has(id))
      .map(({ id, name, rawName, category }) => ({
        description: '',
        id,
        name,
        ...(rawName === undefined ? {} : { rawName }),
        scope: team ? { type: 'PROJECT', project: { id: PROJECT_ID } } : { type: 'GLOBAL' },
        statusCategory: category,
        statusReference: reference(id)
      })),
    workflows: given.map(([name, { statuses, transitions, project }]) => ({
      id: `workflow-${name}`,
      name: `Flux ${name}`,
      queryContext: [{ project: project ?? PROJECT_ID, issueTypes: typesOf(name) }],
      statuses: statuses.map((id) => ({ deprecated: false, statusReference: reference(id) })),
      transitions: transitions.map(({ type, to, from, id: own, validators, conditions, transitionScreen }, index) => ({
        actions: [],
        description: '',
        id: own ?? String(index + 1),
        links: (from ?? []).map((id) => ({ fromPort: 0, fromStatusReference: reference(id), toPort: 0 })),
        name: `Passage ${index}`,
        toStatusReference: reference(to),
        triggers: [],
        type,
        validators: validators ?? [],
        conditions,
        transitionScreen
      }))
    }))
  }
}

/** The id of an issue, which every read of it gives: the one it was created with, when it was moved to another key. */
export const issueId = (key: string): string => String(Number(key.split('-')[1]) + (key.startsWith('PROJ-') ? 20000 : 70000))
const idOf = (site: Site, key: string): string => site.issues[key].id ?? issueId(key)

function statusOf(site: Site, id: string): unknown {
  const { name, category } = site.statuses.find((status) => status.id === id) ?? { name: 'Statut factice', category: 'IN_PROGRESS' }
  const categoryKey = { TODO: 'new', IN_PROGRESS: 'indeterminate', DONE: 'done' }[category] ?? 'undefined'
  return { self: PERSONAL.self, id, name, description: '', statusCategory: { self: PERSONAL.self, id: 4, key: categoryKey, name: 'Categorie factice' } }
}

const isSubtask = (site: Site, { type }: SiteIssue): boolean => site.types.find(({ id }) => id === type)?.level === -1
/** An issue inside another one: its parent, or a sub-task. */
const linked = (site: Site, key: string): unknown => {
  const { summary, status } = site.issues[key]
  return { id: idOf(site, key), key, self: PERSONAL.self, fields: { summary, status: statusOf(site, status) } }
}

/** Every field of an issue. `parent` is left out when there is none. */
function fieldsOf(site: Site, key: string, issue: SiteIssue): Record<string, unknown> {
  return {
    project: {
      self: PERSONAL.self,
      id: PROJECT_ID,
      key: issue.project ?? key.split('-')[0],
      name: 'Projet factice',
      projectTypeKey: site.projectType ?? 'software',
      simplified: site.kind === 'team-managed'
    },
    summary: issue.summary,
    description: issue.description ?? null,
    status: statusOf(site, issue.status),
    labels: issue.labels,
    // Always there, empty with none, whether Releases is on or not
    fixVersions: (issue.fixVersions ?? []).map((id) => versionAnswer(site.versions.find((version) => version.id === id) as SiteVersion)),
    issuetype: { self: PERSONAL.self, id: issue.type, name: 'Type factice', subtask: isSubtask(site, issue) },
    ...(issue.parent !== undefined && site.issues[issue.parent] ? { parent: linked(site, issue.parent) } : {}),
    subtasks: Object.keys(site.issues)
      .filter((child) => site.issues[child].parent === key && isSubtask(site, site.issues[child]))
      .map((child) => linked(site, child)),
    creator: personOf(issue.creator),
    created: issue.created ?? NOW,
    updated: issue.updated ?? issue.created ?? NOW,
    assignee: PERSONAL
  }
}
const only = (from: Record<string, unknown>, wanted: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(from).filter(([name]) => wanted.includes(name)))

/** What the adapter may send to the search, and nothing else: another JQL, or a list of ids Jira does not take, is refused. */
const JQL =
  /^(?:parent = "([A-Z]+-\d+)"|parent in \(("[A-Z]+-\d+"(?:,"[A-Z]+-\d+"){0,49})\)|id in \((\d+(?:,\d+)*)\)|project = "([A-Z]+)"(?: AND status = (\d+)| AND created >= "-15m"| AND \((text ~ "\\"FR-[A-Z0-9-]+\\""(?: OR text ~ "\\"FR-[A-Z0-9-]+\\"")*)\)| AND fixVersion = (\d+|"[^"]+")| AND fixVersion is not EMPTY AND statusCategory != Done)?(?: AND issuetype in \((\d+(?:,\d+)*)\))?(?: AND updated >= "-(\d+)m")?)(?: ORDER BY key| ORDER BY created DESC)?$/
/** The words of an ADF document a reader sees. The address a link leads to is not one: Atlassian does not say that its search knows it. */
export const wordsOf = (node: unknown): string => {
  const { text = '', content = [] } = (node ?? {}) as { text?: string; content?: unknown[] }
  return [text, ...content.map(wordsOf)].filter(Boolean).join(' ')
}

/**
 * One page of `POST /search/jql`. The index answers with what it holds (`indexed`), but for the issues named in `reconcileIssues`, which are read as they are.
 * As on the real site, a page is the last one when it is not full, so the last one can be empty, and only a page before it gives a token.
 */
function searchPage(site: Site, asked: SearchBody | undefined): SiteAnswer {
  const jql = JQL.exec(asked?.jql ?? '')
  const known = asked?.reconcileIssues ?? []
  if (!asked || !jql || known.length > 50 || known.some((id) => !Number.isInteger(id))) return 400
  const [, parent, parents, ids, project, status, phrases, release, types, minutes] = jql
  // Bare digits are an id. Between quotes they are a name first: another version can be named with the id of this one (live check L9 of #1580)
  const named = site.versions.find((version) => `"${versionName(version)}"` === release)
  const version = named?.id ?? release?.replaceAll('"', '')
  if (release !== undefined && !site.versions.some(({ id }) => id === version)) return 400
  const wanted = [...(phrases ?? '').matchAll(/\\"(FR-[A-Z0-9-]+)\\"/g)].map(([, id]) => id.toLowerCase())
  // As documented, `text` is the title, the description and the comments
  const says = ({ summary, description, comments = [] }: SiteIssue): string => [summary, wordsOf(description), ...comments.map(({ body }) => wordsOf(body))].join(' ').toLowerCase()
  // A token goes on with the search that made it: the same JQL, and the same ids to reconcile on every page
  const search = createHash('sha256')
    .update(JSON.stringify([asked.jql, known]))
    .digest('hex')
  const [start, given] = asked.nextPageToken === undefined ? ['0', search] : asked.nextPageToken.replace(`"\\${TOKEN_START}`, '').split('-')
  if (given !== search || !/^\d+$/.test(start)) return 400
  const from = Number(start)
  const found = Object.keys(site.issues)
    .map((key) => ({ key, id: idOf(site, key), late: known.includes(Number(idOf(site, key))) ? undefined : site.indexed[key] }))
    .filter(({ late }) => late !== null)
    .map(({ key, id, late }) => ({ key, id, issue: { ...site.issues[key], ...late } }))
    .filter(({ key, id, issue }) =>
      parent !== undefined
        ? issue.parent === parent
        : parents !== undefined
          ? issue.parent !== undefined && parents.split(',').includes(`"${issue.parent}"`)
          : ids !== undefined
            ? ids.split(',').includes(id)
            : key.startsWith(`${project}-`) &&
              (status === undefined || issue.status === status) &&
              (version === undefined || (issue.fixVersions ?? []).includes(version)) &&
              (!asked.jql.includes('is not EMPTY') || ((issue.fixVersions ?? []).length > 0 && site.statuses.find(({ id }) => id === issue.status)?.category !== 'DONE')) &&
              (types === undefined || types.split(',').includes(issue.type)) &&
              (minutes === undefined || Date.now() - Date.parse((issue.updated ?? issue.created ?? NOW).replace(/(\d\d)$/, ':$1')) <= Number(minutes) * 60_000) &&
              // A phrase is made of whole words: FR-A-1 is not in FR-A-12
              (wanted.length === 0 || wanted.some((phrase) => new RegExp(`(?<![a-z0-9])${phrase}(?![a-z0-9])`).test(says(issue))))
    )
  if (asked.jql.endsWith('created DESC')) found.sort((a, b) => (b.issue.created ?? NOW).localeCompare(a.issue.created ?? NOW))
  const size = Math.min(asked.maxResults ?? 50, site.searchPageSize)
  const page = found.slice(from, from + size)
  return {
    body: {
      issues: page.map(({ key, id, issue }) =>
        asked.fields.join() === 'id'
          ? { id }
          : {
              ...PERSONAL,
              expand: '',
              id,
              key,
              ...fieldsAnswer(only(fieldsOf(site, key, issue), asked.fields)),
              ...(asked.properties ? { properties: only(issue.properties, asked.properties) } : {})
            }
      ),
      ...(page.length < size ? { isLast: true } : { isLast: false, nextPageToken: `"\\${TOKEN_START}${from + size}-${search}` })
    }
  }
}

/** The transitions an issue has from its status, with their ids. None without the permission: Jira gives no error. */
function transitionsOf(site: Site, issue: SiteIssue): (SiteTransition & { id: string })[] {
  if (!site.permissions.TRANSITION_ISSUES) return []
  const workflow = site.types.find(({ id }) => id === issue.type)?.workflow ?? 'main'
  return site.workflows[workflow].transitions
    .map((transition, index) => ({ ...transition, id: transition.id ?? String(index + 1) }))
    .filter(({ type, from }) => type === 'GLOBAL' || (type === 'DIRECTED' && from?.includes(issue.status)))
}
const NO_SCREEN = { hasScreen: false, isGlobal: true, isInitial: false, isAvailable: true, isConditional: false, isLooped: false, fields: {} }

/** `fields` as a real site gives it: not there at all when none of the fields asked for has a value. */
const fieldsAnswer = (fields: Record<string, unknown>): { fields?: Record<string, unknown> } => (Object.keys(fields).length === 0 ? {} : { fields })

/** One issue as `GET /issue/{key or id}` gives it: the fields asked for, one that fails left out, and no `parent` when there is none. */
function issueAnswer(site: Site, asked: string, query: URLSearchParams): SiteAnswer {
  const named = /^\d+$/.test(asked) ? Object.keys(site.issues).find((held) => idOf(site, held) === asked) : undefined
  const key = named ?? site.moved[asked.toUpperCase()] ?? asked.toUpperCase()
  const issue = site.issues[key]
  if (!issue) return 404
  const failing = issue.failing ?? []
  const names = (query.get('fields') ?? '').split(',')
  if (query.get('failFast') === 'true' && failing.some((name) => names.includes(name))) return 500
  const properties = query.get('properties')
  const expand = query.get('expand')?.split(',') ?? []
  return {
    body: {
      ...PERSONAL,
      id: idOf(site, key),
      key,
      ...fieldsAnswer(
        only(
          fieldsOf(site, key, issue),
          names.filter((name) => !failing.includes(name))
        )
      ),
      ...(properties === null ? {} : { properties: only(issue.properties, properties.split(',')) }),
      ...(expand.includes('transitions')
        ? {
            transitions: transitionsOf(site, issue).map(({ id, to, onIssue }) => {
              const { fields, ...rest } = { ...NO_SCREEN, ...onIssue }
              return { id, name: `Passage factice ${id}`, to: statusOf(site, to), ...rest, ...(expand.includes('transitions.fields') ? { fields } : {}) }
            })
          }
        : {})
    }
  }
}

/** One comment as Jira gives it, with the person who wrote it. */
const commentAnswer = ({ id, body, author, updateAuthor }: SiteComment): unknown => ({
  self: PERSONAL.self,
  id,
  author: personOf(author),
  updateAuthor: personOf(updateAuthor === undefined ? author : updateAuthor),
  body,
  created: NOW,
  jsdPublic: true
})

/** One page of the comments of an issue, the oldest first. */
function commentPage(site: Site, asked: string, query: URLSearchParams): SiteAnswer {
  const comments = site.issues[site.moved[asked] ?? asked]?.comments ?? []
  if (!site.issues[site.moved[asked] ?? asked]) return 404
  if (query.get('orderBy') !== 'created') return 400
  const startAt = Number(query.get('startAt'))
  const maxResults = Math.min(Number(query.get('maxResults')), site.commentPageSize ?? 100)
  return { body: { startAt, maxResults, total: comments.length, comments: comments.slice(startAt, startAt + maxResults).map(commentAnswer) } }
}

/** The write of a comment on one ticket, and nothing else: a body that holds anything more than an ADF document throws, which fails the run. */
export function allowComments(site: Site, key = 'PROJ-12'): Site {
  site.writes[`POST /rest/api/3/issue/${key}/comment`] = (sent, { issues }) => {
    const { body } = sent as { body: { version: number; type: string; content: unknown[] } }
    if (Object.keys(sent as object).join() !== 'body' || body.version !== 1 || body.type !== 'doc' || !Array.isArray(body.content)) throw new Error('a comment is an ADF document, and nothing else')
    if (JSON.stringify(body).length > 32767) return { status: 400, body: { ...PERSONAL, errors: { comment: 'Message localise' } } }
    const comment = { id: String(30000 + (issues[key].comments ?? []).length), body }
    issues[key].comments = [...(issues[key].comments ?? []), comment]
    return { status: 201, body: commentAnswer(comment) }
  }
  return site
}

const LEVEL = /^complexity:(bug|low|medium|complex)$/i
const keysOf = (value: unknown): string => Object.keys(value as object).join(',')

/**
 * The three writes of a move and of a complexity, on one ticket, and nothing else: another path is refused by the site, and a body that holds anything more
 * throws, which fails the run. Each answers as Jira does.
 */
export function allowMoves(site: Site, key = 'PROJ-12'): Site {
  const at = `/rest/api/3/issue/${key}`
  const issueOf = ({ issues }: Site): SiteIssue => issues[key]
  site.writes[`POST ${at}/transitions`] = (body, current) => {
    const { transition } = body as { transition: { id: string } }
    if (keysOf(body) !== 'transition' || keysOf(transition) !== 'id' || typeof transition.id !== 'string') throw new Error('a move holds the id of its transition, and nothing else')
    const chosen = transitionsOf(current, issueOf(current)).find(({ id }) => id === transition.id)
    // A transition the ticket no longer has: an error message, and no field name
    if (!chosen) return 400
    const { hasScreen, fields } = { ...NO_SCREEN, ...chosen.onIssue } as { hasScreen: boolean; fields?: Record<string, { required: boolean; hasDefaultValue?: boolean }> }
    const missing = Object.entries(fields ?? { resolution: { required: true } }).filter(([, { required, hasDefaultValue }]) => hasScreen && required && !hasDefaultValue)
    if (missing.length > 0) return { status: 400, body: { ...PERSONAL, errors: Object.fromEntries(missing.map(([name]) => [name, 'Message localise'])) } }
    issueOf(current).status = chosen.to
    return 204
  }
  site.writes[`PUT ${at}/properties/sf.workflow`] = (body, current) => {
    const { status, at: date, by, reason } = body as Record<string, string>
    const closing = keysOf(body) === 'status,at,by,reason' && status === 'Done' && ['completed', 'not_planned', 'duplicate'].includes(reason)
    if ((keysOf(body) !== 'status,at,by' && !closing) || by !== 'workflow-cli' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(date))
      throw new Error('the record is {status, at, by}, with the reason of a closing')
    if (Math.abs(Date.now() - Date.parse(date)) > 120_000) throw new Error(`the record is dated ${date}`)
    const known = 'sf.workflow' in issueOf(current).properties
    issueOf(current).properties['sf.workflow'] = { status, at: date, by, ...(closing ? { reason } : {}) }
    return known ? 200 : 201
  }
  site.writes[`PUT ${at}?returnIssue=true`] = (body, current) => {
    const { update } = body as { update: { labels: Record<string, string>[] } }
    if (keysOf(body) !== 'update' || keysOf(update) !== 'labels') throw new Error('only the labels of a ticket are written')
    const issue = issueOf(current)
    for (const change of update.labels) {
      const [verb, label] = Object.entries(change)[0]
      if (keysOf(change) !== verb || !['add', 'remove'].includes(verb) || !LEVEL.test(label)) throw new Error(`a level label is added or removed, nothing else: ${keysOf(change)}`)
      // Jira removes a label in its own spelling only, and has no error for one that is not there (W5 checks it)
      issue.labels = issue.labels.filter((stored) => stored !== label).concat(verb === 'add' ? [label] : [])
    }
    // The fields that were written, and no other: not even `project`, which a real site leaves out when it is asked for too
    return issueAnswer(current, key, new URLSearchParams('fields=labels'))
  }
  return site
}

/**
 * The change of a parent, on one ticket, and nothing else: a body that holds anything more throws, which fails the run. It answers as a real site did (live
 * check L5 of #1579): `fields.parent: null` takes the parent away, the `update` forms answer 204 and change nothing, and a company-managed project moves a
 * sub-task under an Epic. What Jira refuses gets its 400: another ticket than an Epic as the parent of a ticket of level 0, for example.
 */
export function allowLinks(site: Site, key: string): Site {
  site.writes[`PUT /rest/api/3/issue/${key}`] = (body, current) => {
    const { fields, update } = body as { fields?: { parent: { key: string } | null }; update?: { parent: Record<string, unknown>[] } }
    const [verb, ...more] = Object.keys(update?.parent?.[0] ?? {})
    if (keysOf(body) === 'update' && update?.parent?.length === 1 && more.length === 0 && ['set', 'remove'].includes(verb)) return 204
    const parent = fields?.parent?.key
    if (JSON.stringify(body) !== JSON.stringify({ fields: { parent: parent === undefined ? null : { key: parent } } }))
      throw new Error(`only the parent of a ticket is written: ${keysOf(update ?? fields)}`)
    const level = (issue?: SiteIssue): number | undefined => current.types.find(({ id }) => id === issue?.type)?.level
    const moves = level(current.issues[key]) === 0 || (level(current.issues[key]) === -1 && site.kind === 'company-managed' && parent !== undefined)
    if (!moves || (parent !== undefined && level(current.issues[parent]) !== 1)) return { status: 400, body: { ...PERSONAL, errors: { parent: 'Message localise' } } }
    if (parent === undefined) delete current.issues[key].parent
    else current.issues[key].parent = parent
    return 204
  }
  return site
}

/**
 * The marker `ui` and the record of its validation, on one ticket, and nothing else: a body that holds anything more throws, which fails the run. As in Jira,
 * labels are a set, one is removed in its own spelling only, with no error when it is not there, and one with a space gets a 400.
 */
export function allowUi(site: Site, key = 'PROJ-12'): Site {
  const at = `/rest/api/3/issue/${key}`
  site.writes[`PUT ${at}`] = (body, { issues }) => {
    const { update } = body as { update: { labels: Record<string, string>[] } }
    if (keysOf(body) !== 'update' || keysOf(update) !== 'labels' || update.labels.length === 0) throw new Error('only the labels of a ticket are written')
    const labels = new Set(issues[key].labels)
    for (const change of update.labels) {
      const [[verb, label], more] = Object.entries(change)
      if (more || !['add', 'remove'].includes(verb) || label.toLowerCase() !== 'ui') throw new Error(`the label ui is added or removed, nothing else: ${JSON.stringify(change)}`)
      if (verb === 'add') labels.add(label)
      else labels.delete(label)
    }
    issues[key].labels = [...labels]
    return 204
  }
  site.writes[`PUT ${at}/properties/sf.ui-validation`] = (body, { issues }) => {
    if (!['kind,mockup,approvedBy,date', 'kind,supplied,date'].includes(keysOf(body))) throw new Error(`the record is a mockup or what was supplied: ${keysOf(body)}`)
    if (JSON.stringify(body).length > 32768) return { status: 400, body: PERSONAL }
    const known = 'sf.ui-validation' in issues[key].properties
    issues[key].properties['sf.ui-validation'] = body
    return known ? 200 : 201
  }
  return site
}

/** The node types of ADF a description may hold, among the ones the adapter could send. A node Jira does not know is a 400. */
const NODES = ['doc', 'paragraph', 'heading', 'rule', 'blockquote', 'bulletList', 'orderedList', 'listItem', 'codeBlock', 'hardBreak', 'text']
/** `also`: what a person put there with the editor, which a rewrite may leave where it is. */
const sound = (node: unknown, also: string[]): boolean => {
  const { type = '', text, content = [] } = node as { type?: string; text?: unknown; content?: unknown[] }
  return [...NODES, ...also].includes(type) && (type !== 'text' || (typeof text === 'string' && text !== '')) && content.every((child) => sound(child, also))
}

/**
 * The rewrite of a title and a description, on one ticket, and nothing else: another field throws, which fails the run. What Jira refuses gets its 400, with
 * the names of the fields. As on a real site, the answer is an empty 204: only a read says what the ticket holds.
 */
export function allowEdits(site: Site, key: string, { also = [], change }: { also?: string[]; change?: (issue: SiteIssue) => void } = {}): Site {
  site.writes[`PUT /rest/api/3/issue/${key}`] = (body, { issues }) => {
    const { fields } = body as { fields: { summary?: string; description?: { version: number; type: string; content: unknown[] } } }
    if (keysOf(body) !== 'fields' || !['summary', 'description', 'summary,description'].includes(keysOf(fields)))
      throw new Error(`only a title and a description are written: ${keysOf(fields ?? body)}`)
    const { summary, description } = fields
    const wrong = [
      ...(summary === undefined || (summary.trim() !== '' && summary.length <= 255 && !/[\r\n]/.test(summary)) ? [] : ['summary']),
      ...(description === undefined || (description.version === 1 && description.type === 'doc' && sound(description, also) && JSON.stringify(description).length <= 32767) ? [] : ['description'])
    ]
    if (wrong.length > 0) return { status: 400, body: { ...PERSONAL, errors: Object.fromEntries(wrong.map((name) => [name, 'Message localise'])) } }
    if (summary !== undefined) issues[key].summary = summary
    if (description !== undefined) issues[key].description = description
    change?.(issues[key])
    return { status: 204, body: undefined }
  }
  return site
}

/** Whether Jira puts a ticket in these versions: they exist, and none is archived (live check of #1580). */
const takesVersions = (site: Site, asked: { id: string }[]): boolean => asked.every(({ id }) => site.versions.some((version) => version.id === id && !version.archived))

/**
 * The writes of a release, and nothing else: a body that holds anything more throws, which fails the run. A version is created by who administers the project,
 * under a name no other one has, whatever its capitals. The Fix versions of the tickets `keys` are set as a whole, and Jira keeps an archived one with a 204.
 * The record of a version is a property of the project.
 */
export function allowReleases(site: Site, keys: string[] = ['PROJ-12']): Site {
  const administers = site.permissions
  administers.ADMINISTER_PROJECTS = true
  site.writes['POST /rest/api/3/version'] = (body, current) => {
    const { projectId, name, description, releaseDate } = body as { projectId: number; name: string; description?: string; releaseDate?: string }
    if (!/^projectId,name(,description)?(,releaseDate)?$/.test(keysOf(body)) || projectId !== Number(PROJECT_ID)) throw new Error(`a version is created with ${keysOf(body)}`)
    if (!administers.ADMINISTER_PROJECTS) return 404
    const plain = (text: string): string => text.trim().toLowerCase()
    const held = current.versions.some((version) => plain(versionName(version)) === plain(name))
    if (held || name.length > 255 || name !== name.trim()) return { status: 400, body: { ...PERSONAL, errors: { name: 'Message localise' } } }
    const version = {
      id: String(Math.max(200, ...current.versions.map(({ id }) => Number(id))) + 1),
      archived: false,
      name,
      ...(description ? { description } : {}),
      ...(releaseDate ? { releaseDate } : {})
    }
    current.versions.push(version)
    // Every person the site names is private, and so is the address
    return { status: 201, body: { ...PERSONAL, driver: PERSONAL.accountId, ...versionAnswer(version) } }
  }
  for (const key of keys) {
    const other = site.writes[`PUT /rest/api/3/issue/${key}`]
    site.writes[`PUT /rest/api/3/issue/${key}`] = (body, current) => {
      const { fields } = body as { fields: { fixVersions: { id: string }[] } }
      if (other && !fields?.fixVersions) return other(body, current)
      if (JSON.stringify(body) !== JSON.stringify({ fields: { fixVersions: [{ id: fields?.fixVersions?.[0]?.id }] } })) throw new Error('the Fix versions are set to one version, by its id')
      if (!takesVersions(current, fields.fixVersions)) return { status: 400, body: { ...PERSONAL, errors: { fixVersions: 'Message localise' } } }
      const issue = current.issues[key]
      const kept = (issue.fixVersions ?? []).filter((held) => current.versions.find(({ id }) => id === held)?.archived)
      issue.fixVersions = [...kept, ...fields.fixVersions.map(({ id }) => id)]
      return { status: 204, body: undefined }
    }
  }
  for (const { id } of [...site.versions, { id: '201' }]) {
    site.writes[`PUT /rest/api/3/project/PROJ/properties/sf.milestone.${id}`] = (body, current) => {
      const { pages, framed, acknowledged } = body as { pages: unknown[]; framed: number | null; acknowledged: object[] }
      if (!Array.isArray(pages) || !(framed === null || framed > 0) || !Array.isArray(acknowledged)) throw new Error('a record has its pages, its size and its reasons')
      if (!administers.ADMINISTER_PROJECTS) return 404
      if (JSON.stringify(body).length > 32768) return { status: 400, body: PERSONAL }
      const known = `sf.milestone.${id}` in (current.projectProperties ?? {})
      current.projectProperties = { ...current.projectProperties, [`sf.milestone.${id}`]: body }
      return known ? 200 : 201
    }
  }
  return site
}

/** The body of a creation, as the adapter sent it. */
export interface CreationBody {
  fields: {
    project: { key: string }
    issuetype: { id: string }
    summary: string
    description: { version: number; type: string; content: unknown[] }
    parent?: { key: string }
    labels?: string[]
    fixVersions?: { id: string }[]
  }
  properties: { key: string; value: unknown }[]
}
/** The key the next creation of a site takes. */
export const nextKey = ({ issues }: Site): string => `PROJ-${Math.max(0, ...Object.keys(issues).map((key) => Number(key.split('-')[1]))) + 1}`

/**
 * The creation of an issue, and nothing else. A body with anything more than what a creation sends throws, which fails the run; what Jira itself refuses gets
 * its 400, with the names of the fields. `late` is an index that does not know the new issue yet. `change` is what Jira makes of it otherwise than asked.
 * `offScreen` is a create screen without the Fix versions.
 */
export function allowCreations(site: Site, { late = true, change, offScreen = false }: { late?: boolean; change?: (issue: SiteIssue) => void; offScreen?: boolean } = {}): Site {
  site.writes['POST /rest/api/3/issue'] = (sent, current) => {
    const { fields, properties } = sent as CreationBody
    const known = ['project', 'issuetype', 'summary', 'description', 'parent', 'labels', 'fixVersions']
    if (fields.fixVersions && (fields.fixVersions.length !== 1 || keysOf(fields.fixVersions[0]) !== 'id')) throw new Error('a ticket is created in one version, by its id')
    if (keysOf(sent) !== 'fields,properties' || !Object.keys(fields).every((name) => known.includes(name))) throw new Error('a creation holds its fields and its two properties, and nothing else')
    if (fields.description?.version !== 1 || fields.description.type !== 'doc' || !Array.isArray(fields.description.content)) throw new Error('a description is an ADF document')
    if (properties.map((property) => `${property.key}:${keysOf(property)}`).join() !== 'sf:key,value,sf.workflow:key,value') throw new Error('the properties are sf and sf.workflow')
    const type = current.types.find(({ id }) => id === fields.issuetype.id)
    const parent = fields.parent && current.issues[fields.parent.key]
    const parentLevel = parent && current.types.find(({ id }) => id === parent.type)?.level
    const wrong = [
      ...(fields.project.key === 'PROJ' ? [] : ['project']),
      ...(type ? [] : ['issuetype']),
      ...(fields.summary.trim() === '' || fields.summary.length > 255 || /[\r\n]/.test(fields.summary) ? ['summary'] : []),
      ...(JSON.stringify(fields.description).length > 32767 ? ['description'] : []),
      ...((fields.labels ?? []).some((label) => label === '' || /\s/.test(label) || label.length > 255) ? ['labels'] : []),
      ...(fields.fixVersions && (offScreen || !takesVersions(current, fields.fixVersions)) ? ['fixVersions'] : []),
      // A sub-task has a parent of level 0, a ticket of level 0 an Epic or none, an Epic none
      ...((type?.level === -1 ? parentLevel === 0 : fields.parent === undefined || (type?.level === 0 && parentLevel === 1)) ? [] : ['parent'])
    ]
    if (wrong.length > 0) return { status: 400, body: { ...PERSONAL, errors: Object.fromEntries(wrong.map((name) => [name, 'Message localise'])) } }
    const key = nextKey(current)
    const initial = current.workflows[type?.workflow ?? 'main'].transitions.find((transition) => transition.type === 'INITIAL') as SiteTransition
    const issue: SiteIssue = {
      summary: fields.summary,
      description: fields.description,
      status: initial.to,
      type: fields.issuetype.id,
      labels: fields.labels ?? [],
      created: new Date().toISOString().replace('Z', '+0000'),
      ...(fields.parent ? { parent: fields.parent.key } : {}),
      ...(fields.fixVersions ? { fixVersions: fields.fixVersions.map(({ id }) => id) } : {}),
      properties: Object.fromEntries(properties.map((property) => [property.key, property.value]))
    }
    change?.(issue)
    current.issues[key] = issue
    if (late) current.indexed[key] = null
    return { status: 201, body: { id: idOf(current, key), key, self: PERSONAL.self } }
  }
  return site
}

export interface Sandbox {
  dir: string
  project: string
  cli: string
  log: string
  bin: string
  server: Server
  /** The site the server answers from: the one of the current run. Shared by the copies of a sandbox. */
  served: { site?: Site }
  /** The requests on issues of the current run, and how to end it. */
  running: { calls: number; end?: (signal: NodeJS.Signals) => void }
}

const textOf = (answer: SiteAnswer): string => (typeof answer === 'number' ? JSON.stringify(PERSONAL) : 'raw' in answer ? answer.raw : JSON.stringify(answer.body))
const insteadOf = (site: Site, request: string): SiteAnswer | undefined => Object.entries(site.answers).find(([start]) => request.startsWith(start))?.[1]

/** What Jira says of a key that is held, whoever holds it: a translated text with the name of the other project (P4 of the live checks of #1581). */
export const KEY_HELD = 'Le projet Voisin factice utilise cette cle'

/** Whether a key and a name are free. Both answer 200 whatever they say, and the name comes back as a text that is not JSON, as on a real site. */
function validation(site: Site, url: URL): SiteAnswer | undefined {
  if (url.pathname === '/rest/api/3/projectvalidate/key') {
    const held = (site.taken?.keys ?? []).includes(url.searchParams.get('key') ?? '')
    return { body: { errorMessages: [], errors: held ? { projectKey: KEY_HELD } : {} } }
  }
  if (url.pathname === '/rest/api/3/projectvalidate/validProjectName') {
    const name = url.searchParams.get('name') ?? ''
    return { raw: (site.taken?.names ?? []).includes(name) ? `${name} 2` : name }
  }
  return undefined
}

function answerRequest(site: Site, method: string, at: string, body: string, refuse: (request: string) => void): SiteAnswer {
  const request = `${method} ${at}`
  if (site.live) {
    try {
      return (
        insteadOf(site, request) ?? validation(site, new URL(at, 'http://localhost')) ?? site.live({ method, url: new URL(at, 'http://localhost'), body: body === '' ? undefined : JSON.parse(body) })
      )
    } catch (error) {
      refuse(`${request}: ${(error as Error).message}`)
      return 400
    }
  }
  const search = request === 'POST /rest/api/3/search/jql'
  if (method !== 'GET' && !search && !site.writes[request]) {
    refuse(request)
    return 405
  }
  const instead = insteadOf(site, request)
  if (instead !== undefined) return instead
  if (search) {
    const asked = body === '' ? undefined : (JSON.parse(body) as SearchBody)
    const answer = (): SiteAnswer => searchPage(site, asked)
    return site.onSearch ? site.onSearch({ asked, answer, site }) : answer()
  }
  if (method !== 'GET') {
    try {
      return site.writes[request](body === '' ? undefined : (JSON.parse(body) as unknown), site)
    } catch (error) {
      refuse(`${request}: ${(error as Error).message}`)
      return 400
    }
  }
  const url = new URL(at, 'http://localhost')
  const judged = validation(site, url)
  if (judged !== undefined) return judged
  const released = versionsPage(site, url)
  if (released !== undefined) return released
  const commented = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(url.pathname)?.[1]
  if (commented !== undefined) return commentPage(site, commented, url.searchParams)
  const key = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(url.pathname)?.[1]
  return key === undefined ? 404 : issueAnswer(site, key, url.searchParams)
}

/** Each one gives its environment too, when asked: what it holds is what the adapter lets a child see. */
const stub = (file: string, lines: string[]): void => {
  const log = path.join(path.dirname(file), '../log/environment')
  writeFileSync(file, ['#!/bin/bash', `[ -z "$LOG_ENVIRONMENT" ] || /usr/bin/env >> "${log}"`, ...lines, ''].join('\n'))
  chmodSync(file, 0o755)
}
const realTool = (name: string): string => execFileSync('/usr/bin/which', [name], { encoding: 'utf8' }).trim()
const fileOf = (request: string): string => request.replace(/[^A-Za-z0-9.-]/g, '_')

export async function buildSandbox(): Promise<Sandbox> {
  const dir = await realpath(mkdtempSync(path.join(tmpdir(), 'sf-jira-site-')))
  const skill = path.join(dir, 'project/.claude/skills/sf-tool-jira')
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const refuse = (refused: string): void => appendFileSync(path.join(s.log, 'forbidden'), `${refused}\n`)
      const site = s.served.site as Site
      const [method, at, body] = [request.method as string, request.url as string, Buffer.concat(chunks).toString('utf8')]
      s.running.calls += 1
      const event = site.before?.(s.running.calls, site, `${method} ${at}`) ?? undefined
      // A write no spec allows is refused, whatever was to happen to the call
      const answer = !event || event.applied || (method !== 'GET' && !site.live && !site.writes[`${method} ${at}`]) ? answerRequest(site, method, at, body, refuse) : 500
      const given = event ? event.gives : answer
      if (typeof given === 'string') {
        if (given !== 'lost') s.running.end?.(given)
        request.socket.destroy()
        return
      }
      const whole = typeof given === 'object' && 'body' in given ? given : undefined
      response.writeHead(typeof given === 'number' ? given : (whole?.status ?? 200), { 'content-type': 'application/json', ...whole?.headers })
      response.end(textOf(given))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const s: Sandbox = {
    dir,
    project: path.join(dir, 'project'),
    cli: path.join(skill, 'jira-cli.sh'),
    log: path.join(dir, 'log'),
    bin: path.join(dir, 'bin'),
    server,
    served: {},
    running: { calls: 0 }
  }
  for (const folder of [s.log, s.bin, path.join(dir, 'home'), path.join(dir, 'tmp'), path.join(dir, 'site'), path.dirname(skill)]) await mkdir(folder, { recursive: true })
  execFileSync('/bin/cp', ['-R', ADAPTER, skill])
  // Every command the adapter may start records its arguments: `ps` would show them.
  for (const name of ['git', 'stat', 'tr', 'sed', 'dirname']) stub(path.join(s.bin, name), [`printf '%s\\n' "${name} $*" >> "${s.log}/argv"`, `exec "${realTool(name)}" "$@"`])
  // BROKEN_JQ_CALL=n makes the nth call of jq give nothing, with exit BROKEN_JQ_EXIT
  const counted = [`echo call >> "${s.log}/jq"`, `[ -z "$BROKEN_JQ_CALL" ] || [ "$(grep -c call "${s.log}/jq")" != "$BROKEN_JQ_CALL" ] || exit "$BROKEN_JQ_EXIT"`]
  stub(path.join(s.bin, 'jq'), [`printf '%s\\n' "jq $*" >> "${s.log}/argv"`, ...counted, `exec "${realTool('jq')}" "$@"`])
  stub(path.join(s.bin, 'sleep'), [`printf '%s\\n' "$1" >> "${s.log}/sleeps"`])
  // The account is the fifth argument of both. Empty unless a spec adds an item (addAccount).
  for (const name of ['security', 'secret-tool']) stub(path.join(s.bin, name), [`[ -f "${dir}/keychain/$5" ] || exit 44`, `exec cat "${dir}/keychain/$5"`])
  stub(path.join(s.bin, 'curl'), [
    `printf '%s\\n' "curl $*" >> "${s.log}/argv"`,
    `while IFS= read -r line; do case "$line" in 'url = '* | 'proto = '*) ;; *) config="$config$line"$'\\n' ;; esac; case "$line" in 'url = "'*) url="\${line#*\\"}"; url="\${url%\\"}" ;; 'request = "'*) method="\${line#*\\"}"; method="\${method%\\"}" ;; 'data-raw = '*) data="\${line#*= }" ;; esac; done`,
    `case "$url" in https://${SITE}/*) at="\${url#https://${SITE}}" ;; https://api.atlassian.com/ex/jira/${CLOUD}/*) at="\${url#https://api.atlassian.com/ex/jira/${CLOUD}}" ;; *) echo "$url" >> "${s.log}/forbidden"; exit 6 ;; esac`,
    `who=other; case "$config" in *'user = "${EMAIL}:${TOKEN}"'*) who=daily ;; *'user = "${SETUP_EMAIL}:${SETUP_TOKEN}"'*) who=setup ;; esac`,
    `printf '%s %s\\n' "$method" "$at" >> "${s.log}/requests"`,
    `printf '%s %s %s\\n' "$who" "$method" "$at" >> "${s.log}/signed"`,
    `[ -z "$data" ] || printf '%s\\n' "$data" >> "${s.log}/bodies"`,
    // A file is a GET, or the one POST that only reads (publish). Everything else goes to the server, which refuses a write the spec did not allow (AC-3).
    `name="$method $at"; name="\${name//[^A-Za-z0-9.-]/_}"`,
    `if [ "$method" = POST ]; then call="$(grep -c "^POST " "${s.log}/requests")"; [ ! -f "${dir}/site/$name.$call" ] || name="$name.$call"; fi`,
    `[ ! -f "${dir}/site/$who.$name" ] || name="$who.$name"`,
    `if [ -f "${dir}/site/$name" ]; then exec cat "${dir}/site/$name"; fi`,
    `printf 'url = "http://127.0.0.1:${(server.address() as AddressInfo).port}%s"\\n%s' "$at" "$config" | "${realTool('curl')}" -q -K -`
  ])
  return s
}

/** An account the adapter finds by its label: a 0600 entry, or an item of the keychain, which comes first. `clearAccounts` takes them all away. */
export async function addAccount(s: Sandbox, label: string, values: Record<string, string>, where: 'entry' | 'keychain' = 'entry'): Promise<void> {
  const folder = where === 'entry' ? path.join(s.dir, 'home/.claude/credentials/atlassian') : path.join(s.dir, 'keychain')
  await mkdir(folder, { recursive: true })
  const text = Object.entries(values).map(([key, value]) => `${key}=${value}\n`)
  writeFileSync(path.join(folder, where === 'entry' ? `${label}.env` : label), text.join(''), { mode: 0o600 })
}
export async function clearAccounts(s: Sandbox): Promise<void> {
  for (const folder of ['home/.claude', 'keychain']) await rm(path.join(s.dir, folder), { recursive: true, force: true })
}

export async function removeSandbox(s: Sandbox): Promise<void> {
  await new Promise((resolve) => s.server.close(resolve))
  await rm(s.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

async function publish(s: Sandbox, site: Site): Promise<void> {
  const folder = path.join(s.dir, 'site')
  await rm(folder, { recursive: true, force: true })
  await mkdir(folder)
  for (const name of readdirSync(s.log)) await rm(path.join(s.log, name), { recursive: true, force: true })
  const http = (status: number, body: unknown): string => [`HTTP/2 ${status} `, 'content-type: application/json', '', typeof body === 'string' ? body : JSON.stringify(body)].join('\r\n')
  s.served.site = site
  s.running.calls = 0
  const answer = (request: string, body: unknown): void => {
    const instead = insteadOf(site, request)
    writeFileSync(path.join(folder, fileOf(request)), typeof instead === 'number' ? http(instead, PERSONAL) : http(200, instead ? textOf(instead) : body))
  }
  /** What this account alone gets, whatever the other one does. */
  const answerTo = (who: 'setup' | 'daily', request: string, body: unknown): void => {
    const instead = insteadOf(site, `${who} ${request}`) ?? insteadOf(site, request)
    writeFileSync(path.join(folder, `${who}.${fileOf(request)}`), typeof instead === 'number' ? http(instead, PERSONAL) : http(200, instead ? textOf(instead) : body))
  }
  answerTo('setup', 'GET /rest/api/3/myself', { ...PERSONAL, emailAddress: SETUP_EMAIL, accountId: 'dummy-setup-id' })
  answerTo('daily', 'GET /rest/api/3/myself', PERSONAL)
  for (const who of ['setup', 'daily'] as const) {
    answerTo(who, 'GET /rest/api/3/serverInfo', { ...PERSONAL, baseUrl: `https://${SITE}`, deploymentType: 'Cloud' })
    const rights = { ADMINISTER: { id: '0', key: 'ADMINISTER', name: 'Droit factice', type: 'GLOBAL', havePermission: who === 'setup' } }
    answerTo(who, 'GET /rest/api/3/mypermissions?permissions=ADMINISTER', { permissions: rights })
  }
  if (site.live) return

  const permission = (names: string[]): unknown => ({
    permissions: Object.fromEntries(names.map((key) => [key, { id: '1', key, name: 'Droit factice', type: 'PROJECT', havePermission: site.permissions[key] }]))
  })
  const needed = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES', 'ADD_COMMENTS', 'ADMINISTER_PROJECTS', 'ADMINISTER']
  const access = ['ADMINISTER_PROJECTS', 'VIEW_READONLY_WORKFLOW']
  answer('GET /rest/api/3/myself', PERSONAL)
  answer('GET /rest/api/3/project/PROJ', projectAnswer(site))
  answer(`GET /rest/api/3/mypermissions?projectKey=PROJ&permissions=${needed.join(',')}`, permission(needed))
  answer(`GET /rest/api/3/mypermissions?projectId=${PROJECT_ID}&permissions=${access.join(',')}`, permission(access))
  answer('POST /rest/api/3/workflows/preview', previewAnswer(site))
  site.previewCalls?.forEach((ids, index) => answer(`POST /rest/api/3/workflows/preview.${index + 1}`, previewAnswer(site, ids)))
  answer('GET /rest/api/3/project/PROJ/features', { features: [{ projectId: 1, state: site.releases, feature: 'jsw.agility.releases', localisedName: 'Versions factices' }] })
  for (const { id, fields } of site.types) {
    for (let start = 0; start === 0 || start < fields.length; start += site.pageSize) {
      const page = fields.slice(start, start + site.pageSize).map((entry) => ({ ...entry, key: entry.fieldId, name: 'Champ factice', operations: ['set'], schema: { type: 'string' } }))
      answer(`GET /rest/api/3/issue/createmeta/PROJ/issuetypes/${id}?startAt=${start}&maxResults=200`, { startAt: start, maxResults: site.pageSize, total: fields.length, fields: page })
    }
  }
  answer('GET /rest/agile/1.0/board?projectKeyOrId=PROJ', { maxResults: 50, startAt: 0, isLast: true, values: site.boards.map(({ id }) => ({ id, name: 'Tableau factice', location: PERSONAL })) })
  for (const { id, columns } of site.boards) {
    answer(`GET /rest/agile/1.0/board/${id}/configuration`, {
      id,
      name: 'Tableau factice',
      columnConfig: { columns: columns.map((ids) => ({ name: 'Colonne factice', statuses: ids.map((status) => ({ id: status, self: PERSONAL.self })) })) }
    })
  }
}

/**
 * For a spec that runs the CLI, which runs the adapter by itself (#1577): serves the site, and gives the variables its processes need to reach it. `seen` is
 * what the adapter did since: the requests, and the arguments of every command it started. It fails when one of them is a write or holds a private value.
 */
export async function serveSite(s: Sandbox, site: Site, credentials: Record<string, string> = CLASSIC): Promise<Record<string, string>> {
  await publish(s, site)
  return { HOME: path.join(s.dir, 'home'), TMPDIR: path.join(s.dir, 'tmp'), PATH: `${s.bin}:${hermeticPath('/usr/bin:/bin')}`, ...credentials }
}
export function seen(s: Sandbox): { requests: string[]; argv: string[] } {
  expect(lines(path.join(s.log, 'forbidden'))).toEqual([])
  const argv = lines(path.join(s.log, 'argv'))
  expectNoPrivate(argv.join('\n'))
  return { requests: lines(path.join(s.log, 'requests')), argv }
}
export function expectNoPrivate(text: string): void {
  expect(PRIVATE.filter((value) => text.includes(value))).toEqual([])
}

export interface Run {
  code: number
  stdout: string
  stderr: string
  requests: string[]
  /** The same, after the account that signed each: `setup`, `daily`, or `other` for a token that is neither. */
  signed: string[]
  bodies: string[]
  /** How many times jq was called. */
  jqCalls: number
}
const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])

/** Every file the adapter could leave behind. The ones it keeps on purpose, in the Git folder of a project that has one, are for the spec to read. */
const filesOf = (s: Sandbox): string[] =>
  ['project', 'home', 'tmp']
    .flatMap((folder) => (readdirSync(path.join(s.dir, folder), { recursive: true }) as string[]).map((file) => `${folder}/${file}`))
    .filter((file) => !/^project\/\.git\/saasfoundry(?:\/jira-created|\/jira-closing(?:\/PROJ-\d+)?|\/jira-sent(?:\/[0-9a-f]{32})?)?$/.test(file))
    .sort()

/**
 * Runs one command of the adapter on the site, under `bash -x`, and checks what holds for every run: no write the site does not allow, no private value, no
 * French name, no title in an argument, no file left. `input` is what the command reads on its stdin.
 */
export async function runOnSite(s: Sandbox, site: Site, manifest: unknown, args: string[], env: Record<string, string> = CLASSIC, input: string | Buffer = ''): Promise<Run> {
  await publish(s, site)
  writeFileSync(path.join(s.project, '.saasfoundry.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  const clean: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(clean)) if (/^(ATLASSIAN|JIRA|SF_WORKFLOW)_|_proxy$/i.test(key)) delete clean[key]
  const files = filesOf(s)
  const options = {
    cwd: s.project,
    env: { ...clean, HOME: path.join(s.dir, 'home'), TMPDIR: path.join(s.dir, 'tmp'), PATH: `${s.bin}:${hermeticPath('/usr/bin:/bin')}`, NO_COLOR: '1', ...env },
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024
  }
  let run: { code: number; stdout: string; stderr: string }
  try {
    const running = execFileP('/bin/bash', ['-x', s.cli, ...args], options)
    s.running.end = (signal) => running.child.kill(signal)
    // A command that ends before it reads its stdin closes it: that is no failure of the run
    running.child.stdin?.on('error', () => undefined)
    running.child.stdin?.end(input)
    run = { code: 0, ...(await running) }
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number }
    run = { code: failed.code ?? -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  }

  expect(lines(path.join(s.log, 'forbidden'))).toEqual([])
  const argv = lines(path.join(s.log, 'argv')).join('\n')
  for (const value of [...PRIVATE, ...FRENCH_NAMES, 'factice', 'Type français']) {
    // `describe` is the one command that gives the translated names of the types
    const stdout = args[0] === 'describe' && value === 'Type français' ? '' : run.stdout
    for (const [place, text] of Object.entries({ stdout, stderr: run.stderr, argv })) expect([place, value, text.includes(value)]).toEqual([place, value, false])
  }
  // A body is on stdin, never an argument: no reference, no field of an answer and no title is in one
  expect(argv).not.toMatch(/ref-100|havePermission":|statusReference":/)
  for (const { summary } of Object.values(site.issues)) expect(argv).not.toContain(summary)
  expect(filesOf(s)).toEqual(files)
  return { ...run, requests: lines(path.join(s.log, 'requests')), signed: lines(path.join(s.log, 'signed')), bodies: lines(path.join(s.log, 'bodies')), jqCalls: lines(path.join(s.log, 'jq')).length }
}
