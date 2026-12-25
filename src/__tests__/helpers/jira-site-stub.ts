import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, realpath, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { execFileSync } from './bounded-child'
import { hermeticPath } from './hermetic-path'

/**
 * A Jira Cloud project for the specs of the Jira adapter (#1577). `curl` is a stub that answers by method and path from a site object, and refuses what is
 * neither a GET nor the read-only POST of `workflows/preview`, so `verify` cannot write unseen. Nothing leaves the machine.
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

/** What every answer holds beside the promised fields, and no command may print. */
const PERSONAL = {
  self: `https://${SITE}/rest/api/3/x`,
  emailAddress: EMAIL,
  displayName: 'Dummy Person',
  accountId: 'dummy-account-id',
  lead: { displayName: 'Dummy Person', accountId: 'dummy-account-id' },
  errorMessages: ['Message localise']
}
const PRIVATE = [TOKEN, EMAIL, 'placeholder-site', CLOUD, 'Dummy Person', 'dummy-account-id', 'Message localise']

export type Kind = 'team-managed' | 'company-managed'
export type Preset = 'solo' | 'team'

export interface SiteTransition {
  type: 'INITIAL' | 'GLOBAL' | 'DIRECTED'
  to: string
  from?: string[]
  validators?: unknown[]
  conditions?: unknown
  transitionScreen?: unknown
}
export interface SiteField {
  fieldId: string
  required: boolean
  hasDefaultValue: boolean
}
export interface Site {
  kind: Kind
  archived?: boolean
  versions: { id: string; archived: boolean }[]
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
  /** Answers to give instead, by the start of `<METHOD> <path>`: a status, or a 200 with this body. */
  answers: Record<string, number | { body: unknown }>
  /** The most fields one page of a create screen holds, whatever is asked. */
  pageSize: number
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
        ...(level === 0 ? [field('fixVersions')] : [])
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
      ADMINISTER_PROJECTS: false,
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
    versions: site.versions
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
      transitions: transitions.map(({ type, to, from, ...rules }, index) => ({
        actions: [],
        description: '',
        id: String(index + 1),
        links: (from ?? []).map((id) => ({ fromPort: 0, fromStatusReference: reference(id), toPort: 0 })),
        name: `Passage ${index}`,
        toStatusReference: reference(to),
        triggers: [],
        type,
        validators: [],
        ...rules
      }))
    }))
  }
}

export interface Sandbox {
  dir: string
  project: string
  cli: string
  log: string
  bin: string
}

const stub = (file: string, lines: string[]): void => {
  writeFileSync(file, ['#!/bin/bash', ...lines, ''].join('\n'))
  chmodSync(file, 0o755)
}
const realTool = (name: string): string => execFileSync('/usr/bin/which', [name], { encoding: 'utf8' }).trim()
const fileOf = (request: string): string => request.replace(/[^A-Za-z0-9.-]/g, '_')

export async function buildSandbox(): Promise<Sandbox> {
  const dir = await realpath(mkdtempSync(path.join(tmpdir(), 'sf-jira-site-')))
  const skill = path.join(dir, 'project/.claude/skills/sf-tool-jira')
  const s: Sandbox = { dir, project: path.join(dir, 'project'), cli: path.join(skill, 'jira-cli.sh'), log: path.join(dir, 'log'), bin: path.join(dir, 'bin') }
  for (const folder of [s.log, s.bin, path.join(dir, 'home'), path.join(dir, 'site'), path.dirname(skill)]) await mkdir(folder, { recursive: true })
  execFileSync('/bin/cp', ['-R', ADAPTER, skill])
  // Every command the adapter may start records its arguments: `ps` would show them.
  for (const name of ['jq', 'git', 'stat', 'tr', 'sed', 'dirname']) stub(path.join(s.bin, name), [`printf '%s\\n' "${name} $*" >> "${s.log}/argv"`, `exec "${realTool(name)}" "$@"`])
  stub(path.join(s.bin, 'sleep'), [`printf '%s\\n' "$1" >> "${s.log}/sleeps"`])
  for (const name of ['security', 'secret-tool']) stub(path.join(s.bin, name), ['exit 44'])
  stub(path.join(s.bin, 'curl'), [
    `printf '%s\\n' "curl $*" >> "${s.log}/argv"`,
    `while IFS= read -r line; do case "$line" in 'url = "'*) url="\${line#*\\"}"; url="\${url%\\"}" ;; 'request = "'*) method="\${line#*\\"}"; method="\${method%\\"}" ;; 'data-raw = '*) data="\${line#*= }" ;; esac; done`,
    `case "$url" in https://${SITE}/*) at="\${url#https://${SITE}}" ;; https://api.atlassian.com/ex/jira/${CLOUD}/*) at="\${url#https://api.atlassian.com/ex/jira/${CLOUD}}" ;; *) echo "$url" >> "${s.log}/forbidden"; exit 6 ;; esac`,
    `printf '%s %s\\n' "$method" "$at" >> "${s.log}/requests"`,
    `[ -z "$data" ] || printf '%s\\n' "$data" >> "${s.log}/bodies"`,
    // AC-3: a GET, or the one POST that only reads
    `case "$method $at" in "GET "* | "POST /rest/api/3/workflows/preview") ;; *) echo "$method $at" >> "${s.log}/forbidden" ;; esac`,
    `name="$method $at"; name="\${name//[^A-Za-z0-9.-]/_}"`,
    `if [ "$method" = POST ]; then call="$(grep -c "^POST " "${s.log}/requests")"; [ ! -f "${dir}/site/$name.$call" ] || name="$name.$call"; fi`,
    `[ -f "${dir}/site/$name" ] || name=not-found`,
    `cat "${dir}/site/$name"`
  ])
  return s
}

export const removeSandbox = (s: Sandbox): Promise<void> => rm(s.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })

async function publish(s: Sandbox, site: Site): Promise<void> {
  const folder = path.join(s.dir, 'site')
  await rm(folder, { recursive: true, force: true })
  await mkdir(folder)
  for (const name of readdirSync(s.log)) await rm(path.join(s.log, name), { recursive: true, force: true })
  const http = (status: number, body: unknown): string => [`HTTP/2 ${status} `, 'content-type: application/json', '', typeof body === 'string' ? body : JSON.stringify(body)].join('\r\n')
  writeFileSync(path.join(folder, 'not-found'), http(404, PERSONAL))
  const answer = (request: string, body: unknown): void => {
    const instead = Object.entries(site.answers).find(([start]) => request.startsWith(start))?.[1]
    writeFileSync(path.join(folder, fileOf(request)), typeof instead === 'number' ? http(instead, PERSONAL) : http(200, instead ? instead.body : body))
  }

  const permission = (names: string[]): unknown => ({
    permissions: Object.fromEntries(names.map((key) => [key, { id: '1', key, name: 'Droit factice', type: 'PROJECT', havePermission: site.permissions[key] }]))
  })
  const needed = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES', 'ADD_COMMENTS']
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

export interface Run {
  code: number
  stdout: string
  stderr: string
  requests: string[]
  bodies: string[]
}
const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])

/** Runs one command of the adapter on the site, under `bash -x`, and checks what holds for every run: no write, no private value, no French name. */
export async function runOnSite(s: Sandbox, site: Site, manifest: unknown, args: string[], env: Record<string, string> = CLASSIC): Promise<Run> {
  await publish(s, site)
  writeFileSync(path.join(s.project, '.saasfoundry.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  const clean: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(clean)) if (key.startsWith('ATLASSIAN_') || key.startsWith('JIRA_') || /_proxy$/i.test(key)) delete clean[key]
  const options = { cwd: s.project, env: { ...clean, HOME: path.join(s.dir, 'home'), PATH: `${s.bin}:${hermeticPath('/usr/bin:/bin')}`, NO_COLOR: '1', ...env }, timeout: 60_000 }
  let run: { code: number; stdout: string; stderr: string }
  try {
    run = { code: 0, ...(await execFileP('/bin/bash', ['-x', s.cli, ...args], options)) }
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number }
    run = { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  }

  expect(lines(path.join(s.log, 'forbidden'))).toEqual([])
  const argv = lines(path.join(s.log, 'argv')).join('\n')
  for (const value of [...PRIVATE, ...FRENCH_NAMES, 'factice', 'Type français']) {
    // `describe` is the one command that gives the translated names of the types
    const stdout = args[0] === 'describe' && value === 'Type français' ? '' : run.stdout
    for (const [place, text] of Object.entries({ stdout, stderr: run.stderr, argv })) expect([place, value, text.includes(value)]).toEqual([place, value, false])
  }
  // A body is on stdin, never an argument: no reference and no field of an answer is in one
  expect(argv).not.toMatch(/ref-100|havePermission":|statusReference":/)
  return { ...run, requests: lines(path.join(s.log, 'requests')), bodies: lines(path.join(s.log, 'bodies')) }
}
