import { KEY_HELD, type LiveRequest, type Site, type SiteAnswer, siteOf } from './jira-site-stub'

/**
 * A Jira site on which a project is created, for `provision` (#1581). It answers as a real site did on 2026-12-28, for a site administrator who reads Jira
 * in French (live checks W1 to W7, L3, L5, L7 and L8):
 * - the project, its six types and its workflow are there at once, and the description reads back equal;
 * - `Done` and `In Progress` of the template are statuses of the whole site, `To Do` and `In Review` are of the project; names are translated, `rawName` is not;
 * - the references of a preview change with each answer, which Atlassian documents;
 * - the first update of the workflow gives a task, and is only made once that task was read as COMPLETE;
 * - the statuses that left the workflow and belong to the project stay attached to it until they are deleted;
 * - the board keeps the columns of the template; no create screen lists Fix versions, though a creation takes it (live check L3 of #1580);
 * - a project in the trash is 404 by id and by key, a second deletion too, its statuses still answer, and its key stays held.
 *
 * What Jira would do and must never be asked (a status of the site created, renamed or deleted, a permanent deletion) is done, as Jira would, and noted in
 * `harm`, which every spec compares with nothing. A call of another shape throws, which fails the run.
 */
export interface NewStatus {
  id: string
  name: string
  rawName: string
  description: string
  category: string
  /** The id of its project, or none for a status of the whole site. */
  project?: string
}
export interface NewProject {
  id: string
  key: string
  name: string
  description: string
  style: string
  archived?: boolean
  trashed: boolean
}
export interface Flow {
  versionNumber: number
  statuses: string[]
  transitions: { type: string; to: string; links: unknown[]; validators: unknown[] }[]
}
export interface World {
  projects: NewProject[]
  /** A former key, and the id of the project that had it. */
  formerKeys: Record<string, string>
  statuses: NewStatus[]
  flow: Flow
  /** How many tickets the project holds. */
  tickets: number
  releases: string
  columns: string[][]
  /** The scope Jira gives for a status, by id, when not its own. */
  scopes?: Record<string, unknown>
  /** What an update asked for, until its task is COMPLETE, and how many reads of the task say RUNNING first. */
  pending?: Flow
  taskReads: number
  harm: string[]
  /** Every write, in order, with its body. */
  writes: { request: string; body: unknown }[]
}
export type NewSite = Site & { world: World }

export const NEW_ID = '10200'
const WORKFLOW_ID = 'dummy-workflow-id'
const VERSION_ID = 'dummy-version-id'
const TASK_ID = '10900'
const TYPES = [
  { id: '10110', name: 'Epic', hierarchyLevel: 1 },
  { id: '10111', name: 'Subtask', hierarchyLevel: -1 },
  { id: '10112', name: 'Tâche factice', hierarchyLevel: 0 },
  { id: '10113', name: 'Story', hierarchyLevel: 0 },
  { id: '10114', name: 'Feature', hierarchyLevel: 0 },
  { id: '10115', name: 'Bug', hierarchyLevel: 0 }
]
/** The statuses of the whole site: two the template uses, and one of somebody else's project. */
export const SITE_STATUSES: NewStatus[] = [
  { id: '3', name: 'En cours factice', rawName: 'In Progress', description: 'Texte factice du site', category: 'IN_PROGRESS' },
  { id: '10002', name: 'Fini factice', rawName: 'Done', description: '', category: 'DONE' },
  { id: '10050', name: 'Autre factice', rawName: 'Elsewhere', description: 'x', category: 'TODO' }
]
const ERROR = (name: string): SiteAnswer => ({ status: 400, body: { errorMessages: ['Message localise'], errors: { [name]: KEY_HELD } } })
const keysOf = (value: unknown): string => Object.keys(value as object).join()
const must = (holds: boolean, what: string): void => {
  if (!holds) throw new Error(what)
}
/** The writes a run may send, as `<METHOD> <path>` with ids as `*`. The two POSTs that only read are not among them. */
export const writesOf = ({ world }: NewSite): string[] => world.writes.map(({ request }) => request.replace(/\d{4,}/g, '*'))
/** The statuses of the whole site as they are now. */
export const siteStatuses = ({ world }: NewSite): NewStatus[] => world.statuses.filter(({ project }) => project === undefined)

export function newSite(change: (world: World) => void = () => undefined): NewSite {
  const world: World = {
    projects: [],
    formerKeys: {},
    statuses: structuredClone(SITE_STATUSES),
    flow: { versionNumber: 0, statuses: [], transitions: [] },
    tickets: 0,
    releases: 'DISABLED',
    columns: [],
    taskReads: 1,
    harm: [],
    writes: []
  }
  change(world)
  let nextId = 10300
  let answers = 0
  let task = ''
  /** The references of the last preview, by status id: the ones an update has to use. */
  let references: Record<string, string> = {}

  const named = (idOrKey: string): NewProject | undefined => world.projects.find(({ id, key, trashed }) => !trashed && (id === idOrKey || key === idOrKey || world.formerKeys[idOrKey] === id))
  const own = (): NewProject | undefined => world.projects.find(({ id }) => id === NEW_ID)
  const statusOf = (id: string): NewStatus | undefined => world.statuses.find((status) => status.id === id)
  const scopeOf = ({ id, project }: NewStatus): unknown =>
    world.scopes && id in world.scopes ? world.scopes[id] : project === undefined ? { type: 'GLOBAL' } : { type: 'PROJECT', project: { id: project } }
  const shown = (status: NewStatus): unknown => ({ id: status.id, name: status.name, description: status.description, statusCategory: status.category, scope: scopeOf(status) })

  function create(body: unknown): SiteAnswer {
    const { key, name, description } = body as Record<string, string>
    must(keysOf(body) === 'key,name,description,projectTypeKey,projectTemplateKey,leadAccountId', `the creation holds ${keysOf(body)}`)
    must((body as Record<string, string>).leadAccountId === 'dummy-setup-id', 'the lead is the setup account')
    must((body as Record<string, string>).projectTemplateKey === 'com.pyxis.greenhopper.jira:gh-simplified-agility-kanban', 'the template is the team-managed Kanban one')
    if (world.projects.some((project) => project.key === key) || world.formerKeys[key]) return ERROR('projectKey')
    world.projects.push({ id: NEW_ID, key, name, description, style: 'next-gen', trashed: false })
    world.statuses.push(
      { id: '10201', name: 'A faire factice', rawName: 'To Do', description: '', category: 'TODO', project: NEW_ID },
      { id: '10202', name: 'Revue factice', rawName: 'In Review', description: 'Texte factice', category: 'IN_PROGRESS', project: NEW_ID }
    )
    const template = ['10201', '3', '10202', '10002']
    world.columns = template.map((id) => [id])
    world.flow = {
      versionNumber: 0,
      statuses: template,
      transitions: [{ type: 'INITIAL', to: '10201', links: [], validators: [] }, ...template.map((to) => ({ type: 'GLOBAL', to, links: [], validators: [] }))]
    }
    return { status: 201, body: { self: 'https://placeholder-site.atlassian.net/x', id: Number(NEW_ID), key } }
  }

  function preview(body: unknown): SiteAnswer {
    const { projectId, issueTypeIds } = body as { projectId: string; issueTypeIds: string[] }
    if (!named(projectId)) return 404
    answers += 1
    references = Object.fromEntries(world.flow.statuses.map((id) => [id, `reference-${answers}-${id}`]))
    return {
      body: {
        statuses: world.flow.statuses.map((id) => {
          const status = statusOf(id) as NewStatus
          return { ...(shown(status) as object), rawName: status.rawName, statusReference: references[id] }
        }),
        workflows: [
          {
            id: WORKFLOW_ID,
            name: 'Flux factice',
            description: '',
            scope: { type: 'PROJECT', project: { id: projectId } },
            version: { id: VERSION_ID, versionNumber: world.flow.versionNumber },
            queryContext: [{ project: projectId, issueTypes: issueTypeIds }],
            statuses: world.flow.statuses.map((id) => ({ deprecated: false, statusReference: references[id] })),
            transitions: world.flow.transitions.map(({ to, ...transition }, index) => ({
              ...transition,
              id: String(index + 1),
              name: 'Passage factice',
              toStatusReference: references[to],
              actions: [],
              triggers: []
            }))
          }
        ]
      }
    }
  }

  function renameStatuses(body: unknown): SiteAnswer {
    for (const { id, name, statusCategory, description } of (body as { statuses: Record<string, string>[] }).statuses) {
      const status = statusOf(id)
      if (!status) return 404
      if (status.project !== NEW_ID) world.harm.push(`renamed the status ${id}`)
      Object.assign(status, { name, rawName: name, category: statusCategory, description })
    }
    return 204
  }

  function createStatuses(body: unknown): SiteAnswer {
    const { scope, statuses } = body as { scope: { type: string; project?: { id: string } }; statuses: Record<string, string>[] }
    const project = scope.type === 'PROJECT' ? scope.project?.id : undefined
    if (project !== NEW_ID) world.harm.push('created a status outside the project')
    const taken = world.statuses.filter((status) => status.project === project).map(({ rawName }) => rawName.toLowerCase())
    if (statuses.some(({ name }) => taken.includes(name.toLowerCase()))) return ERROR('name')
    const made = statuses.map(({ name, statusCategory, description }) => ({ id: String(nextId++), name, rawName: name, description: description ?? '', category: statusCategory, project }))
    world.statuses.push(...made)
    // The order of the answer is not documented
    return { body: made.map(shown).reverse() }
  }

  function updateWorkflow(body: unknown): SiteAnswer {
    interface Sent {
      statuses: { id: string; name: string; statusCategory: string; statusReference: string; description?: string }[]
      workflows: {
        id: string
        version: { id: string; versionNumber: number }
        statuses: { statusReference: string }[]
        transitions: { type: string; toStatusReference: string; links: unknown[] }[]
        statusMappings?: { issueTypeId: string; projectId: string; statusMigrations: { oldStatusReference: string; newStatusReference: string }[] }[]
      }[]
    }
    const { statuses, workflows } = body as Sent
    const [flow] = workflows
    must(workflows.length === 1 && flow.id === WORKFLOW_ID, 'one workflow, the one of the project')
    if (flow.version.id !== VERSION_ID || flow.version.versionNumber !== world.flow.versionNumber) return 409
    for (const { id, statusReference } of statuses) {
      if (!statusOf(id)) return 400
      // One of the workflow keeps the reference of the last preview, a new one takes a UUID
      const known = references[id]
      if (known === undefined ? !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(statusReference) : statusReference !== known) return 400
    }
    const byReference = Object.fromEntries(statuses.map(({ id, statusReference }) => [statusReference, id]))
    if (Object.keys(byReference).length !== statuses.length) return 400
    const kept = flow.statuses.map(({ statusReference }) => byReference[statusReference])
    if (kept.includes(undefined as unknown as string)) return 400
    const gone = world.flow.statuses.filter((id) => !kept.includes(id))
    // Every status that leaves is named, and every type says where its tickets go
    if (gone.some((id) => !statuses.some((status) => status.id === id))) return 400
    const mapped = (flow.statusMappings ?? []).filter(
      ({ projectId, statusMigrations }) =>
        projectId === NEW_ID &&
        gone.every((id) => statusMigrations.some(({ oldStatusReference, newStatusReference }) => oldStatusReference === references[id] && kept.includes(byReference[newStatusReference])))
    )
    if (gone.length > 0 && TYPES.some(({ id }) => !mapped.some(({ issueTypeId }) => issueTypeId === id))) return 400
    for (const { id, name, statusCategory, description } of statuses) {
      const status = statusOf(id) as NewStatus
      if (name === status.rawName && statusCategory === status.category && (description ?? '') === status.description) continue
      if (status.project === undefined) world.harm.push(`changed the status ${id} of the site`)
      Object.assign(status, { name, rawName: name, category: statusCategory, description: description ?? '' })
    }
    const next: Flow = {
      versionNumber: world.flow.versionNumber + 1,
      statuses: [...kept, ...gone.filter((id) => statusOf(id)?.project === NEW_ID)],
      transitions: flow.transitions.map(({ type, toStatusReference, links }) => ({ type, to: byReference[toStatusReference], links, validators: [] }))
    }
    const first = task === ''
    if (first) world.pending = next
    else world.flow = next
    task = TASK_ID
    return { body: { statuses: [], workflows: [], taskId: first ? TASK_ID : null } }
  }

  function readTask(): SiteAnswer {
    if (world.taskReads > 0) {
      world.taskReads -= 1
      return { body: { id: TASK_ID, status: 'RUNNING', progress: 50, description: 'Message localise' } }
    }
    if (world.pending) world.flow = world.pending
    world.pending = undefined
    return { body: { id: TASK_ID, status: 'COMPLETE', progress: 100, description: 'Message localise' } }
  }

  function deleteStatuses(ids: string[]): SiteAnswer {
    for (const id of ids) {
      const status = statusOf(id)
      if (!status) return 404
      if (status.project !== NEW_ID) world.harm.push(`deleted the status ${id}`)
      world.statuses = world.statuses.filter((other) => other !== status)
      world.flow = { ...world.flow, statuses: world.flow.statuses.filter((other) => other !== id), transitions: world.flow.transitions.filter(({ to }) => to !== id) }
      world.columns = world.columns.map((column) => column.filter((other) => other !== id))
    }
    return 204
  }

  function removeProject(id: string, undo: string | null): SiteAnswer {
    if (!/^\d+$/.test(id)) world.harm.push('deleted a project by its key')
    if (undo !== 'true') world.harm.push('deleted a project for good')
    const project = named(id)
    if (!project) return 404
    if (project.id !== NEW_ID) world.harm.push('deleted the project of somebody else')
    project.trashed = true
    return 204
  }

  function readProject(idOrKey: string): SiteAnswer {
    const project = named(idOrKey)
    if (!project) return 404
    const { id, key, name, description, style, archived } = project
    return {
      body: {
        self: 'https://placeholder-site.atlassian.net/x',
        ...{ id, key, name, description, style, archived },
        isPrivate: false,
        lead: { displayName: 'Dummy Person', accountId: 'dummy-setup-id' },
        issueTypes: TYPES.map((type) => ({ ...type, subtask: type.hierarchyLevel === -1 })),
        versions: []
      }
    }
  }

  const features = (): SiteAnswer => ({
    body: {
      features: [
        { projectId: Number(NEW_ID), state: 'ENABLED', feature: 'jsw.agility.board' },
        { projectId: Number(NEW_ID), state: world.releases, feature: 'jsw.agility.releases', localisedName: 'Versions factices' }
      ]
    }
  })

  function createScreen(): SiteAnswer {
    const fields = ['summary', 'issuetype', 'project', 'description', 'labels', 'parent']
    return {
      body: {
        startAt: 0,
        maxResults: 200,
        total: fields.length,
        fields: fields.map((fieldId) => ({ fieldId, required: ['summary', 'issuetype', 'project'].includes(fieldId), hasDefaultValue: false }))
      }
    }
  }

  function live({ method, url, body }: LiveRequest): SiteAnswer {
    const at = url.pathname.replace(/^\/rest\/(api\/3|agile\/1\.0)\//, '')
    const request = `${method} ${at}`
    const reads = ['POST workflows/preview', 'POST search/jql'].includes(request)
    if (method !== 'GET' && !reads) world.writes.push({ request: `${request}${url.search}`, body })
    const part = at.split('/')
    if (request === 'POST project') return create(body)
    if (request === 'POST workflows/preview') return preview(body)
    if (request === 'POST workflows/update') return updateWorkflow(body)
    if (request === 'POST statuses') return createStatuses(body)
    if (request === 'PUT statuses') return renameStatuses(body)
    if (request === 'DELETE statuses') return deleteStatuses(url.searchParams.getAll('id'))
    if (request === 'GET statuses') {
      return { body: url.searchParams.getAll('id').flatMap((id) => (statusOf(id) ? [shown(statusOf(id) as NewStatus)] : [])) }
    }
    if (request === 'POST search/jql') {
      const { jql } = body as { jql: string }
      // What verify asks of a project whose tickets have no version
      if (/^project = "[A-Z]+" AND fixVersion is not EMPTY AND statusCategory != Done ORDER BY key$/.test(jql)) return { body: { issues: [], isLast: true } }
      must(jql === `project = ${NEW_ID}`, `the search is ${jql}`)
      return { body: { issues: world.tickets > 0 ? [{ id: '20001' }] : [], isLast: world.tickets < 2, ...(world.tickets < 2 ? {} : { nextPageToken: 'dummy' }) } }
    }
    if (part[0] === 'task' && method === 'GET') return part[1] === TASK_ID ? readTask() : 404
    if (part[0] === 'project' && part.length === 2) {
      if (method === 'GET') return readProject(part[1])
      if (method === 'DELETE') return removeProject(part[1], url.searchParams.get('enableUndo'))
      if (method === 'PUT') {
        must(keysOf(body) === 'description' && part[1] === NEW_ID, 'only the description of the new project is written')
        ;(own() as NewProject).description = (body as { description: string }).description
        return readProject(part[1])
      }
    }
    if (part[0] === 'project' && part[2] === 'features') {
      if (method === 'PUT') {
        must(part[3] === 'jsw.agility.releases' && part[1] === NEW_ID && JSON.stringify(body) === '{"state":"ENABLED"}', 'only Releases is turned on')
        world.releases = 'ENABLED'
      }
      return features()
    }
    if (request === 'GET mypermissions') {
      return { body: { permissions: Object.fromEntries((url.searchParams.get('permissions') ?? '').split(',').map((name) => [name, { havePermission: true }])) } }
    }
    if (at.startsWith('issue/createmeta/')) return createScreen()
    if (request === 'GET board') return { body: { values: [{ id: 7, name: 'Tableau factice' }], isLast: true } }
    if (request === 'GET board/7/configuration') {
      return { body: { id: 7, columnConfig: { columns: world.columns.map((ids) => ({ name: 'Colonne factice', statuses: ids.map((id) => ({ id })) })) } } }
    }
    throw new Error('a call this site does not know')
  }

  return Object.assign({ ...siteOf('team-managed', 'solo'), live }, { world })
}
