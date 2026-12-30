import { execFile } from 'child_process'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { buildSandbox, type Kind, manifestOf, removeSandbox, type Sandbox, seen, serveSite, type Site, siteOf } from './jira-site-stub'
import { githubOrigin } from './lines-forge-stub'
import type { FakePr } from './number-style-world'
import { initPushedRepo, type PushedRepo, sandboxGitEnv } from './pushed-git-sandbox'

/**
 * One project on GitHub Projects and the same one on Jira, for the specs of the lines (FR-BRD-006, AC-1, #1580). Each is a real repository with a real origin,
 * the workflow scripts and the board adapter as a project has them, and the built CLI. Only the two tools are doubles: `gh` answers from a file, and Jira is the
 * stub site. Ticket 12 is `12` on the first one and `PROJ-12` on the second.
 */
const SF = path.resolve(__dirname, '../../../bin/sf.js')
const GH = path.resolve(__dirname, 'number-style-gh.cjs')
/** The one origin names. */
const REPO = 'example/lines'
const SKILLS = path.resolve(__dirname, '../../../.claude/skills')
const WORKFLOW = '.claude/skills/sf-workflow/workflow-cli.sh'

export interface Release {
  name: string
  due?: string
  closed?: boolean
}
export interface Ticket {
  title: string
  status: string
  release?: string
  parent?: number
  labels?: string[]
  epic?: boolean
  /** What the search index of Jira still says of its status. */
  indexed?: string
}
export interface World {
  releases: Release[]
  tickets: Record<number, Ticket>
  /** What the tool does not answer. */
  unreadable?: 'releases' | 'tickets'
}
export interface Run {
  code: number
  stdout: string
  stderr: string
}

export interface Board {
  name: 'GitHub' | 'Jira'
  repo: PushedRepo
  /** The ticket as the commands take it. */
  id: (ticket: number) => string
  put: (world: World, workflow?: Record<string, unknown>) => void
  sf: (...args: string[]) => Promise<Run>
  workflow: (...args: string[]) => Promise<Run>
  cleanup: () => Promise<void>
}
export interface JiraBoard extends Board {
  sandbox: Sandbox
  /** The site of the last `put`, which the commands change. */
  site: () => Site
  /** What `gh` was asked since the board was built. */
  gh: () => string[]
  setPulls: (prs: FakePr[], diffs?: Record<number, string>) => void
}

const start = (program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Run> =>
  new Promise((resolve) => {
    const child = execFile(program, args, { cwd, env, timeout: 240_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr })
    )
    child.stdin?.end()
  })

const script = (file: string, line: string): void => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `#!/bin/bash\n${line}\n`)
  chmodSync(file, 0o755)
}

/** The repository, the skills and the CLI of a project in `dir`, whose `gh` is in `bin`. One on Jira has no adapter of GitHub Projects. */
function projectIn(board: Board['name'], dir: string, bin: string): PushedRepo {
  const repo = initPushedRepo(dir, 'feature/1-other')
  repo.git(['checkout', '-q', 'develop'])
  appendFileSync(path.join(dir, '.git/info/exclude'), 'node_modules/\n')
  githubOrigin((args) => repo.git(args), repo.originDir)
  for (const skill of ['sf-workflow', ...(board === 'GitHub' ? ['sf-tool-github-projects'] : [])]) cpSync(path.join(SKILLS, skill), path.join(dir, '.claude/skills', skill), { recursive: true })
  script(path.join(dir, 'node_modules/.bin/saasfoundryai'), `exec "${process.execPath}" "${SF}" "$@"`)
  script(path.join(bin, 'gh'), `exec "${process.execPath}" "${GH}" "$@"`)
  return repo
}

const cleanEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(sandboxGitEnv()).filter(([name]) => !/^(ATLASSIAN|JIRA|SF|GITHUB|GH)_|_proxy$/i.test(name)))
const manifestWith = (workflow: Record<string, unknown>, changes: Record<string, unknown>): string =>
  JSON.stringify({
    version: '1.6.0',
    generatedAt: '2026-12-01T00:00:00.000Z',
    structure: 'cli',
    projectName: 'acme',
    workflow: { workingBranch: 'develop', prTargetBranch: 'develop', releaseBranch: 'master', ...workflow, ...changes }
  })

function runnersOf(dir: string, envOf: () => Promise<NodeJS.ProcessEnv>, after: () => void = () => undefined): Pick<Board, 'sf' | 'workflow'> {
  const run = async (program: string, args: string[]): Promise<Run> => {
    const done = await start(program, args, dir, { ...cleanEnv(), SF_SKILL_NO_WARN: '1', FORCE_COLOR: '0', NO_COLOR: '1', ...(await envOf()) })
    after()
    return done
  }
  return {
    sf: (...args) => run(process.execPath, [SF, 'workflow', 'line', ...args]),
    workflow: (...args) => run('/bin/bash', [WORKFLOW, ...args])
  }
}

export function githubBoard(): Board {
  const root = mkdtempSync(path.join(tmpdir(), 'sf-line-board-'))
  const [dir, bin, state] = [path.join(root, 'project'), path.join(root, 'bin'), path.join(root, 'gh.json')]
  mkdirSync(dir)
  const repo = projectIn('GitHub', dir, bin)
  const put = ({ releases, tickets, unreadable }: World, workflow: Record<string, unknown> = {}): void => {
    const numberOf = (name: string): number => releases.findIndex((release) => release.name === name) + 1
    const milestones = releases.map(({ name, due, closed }) => ({ number: numberOf(name), title: name, state: closed ? 'closed' : 'open', due_on: due ? `${due}T08:00:00Z` : null }))
    const open = (name: string): unknown[] =>
      Object.entries(tickets)
        .filter(([, { release, status }]) => release === name && status !== 'Done')
        .map(([number, { title, parent }]) => ({
          number: Number(number),
          title,
          html_url: `https://github.com/${REPO}/issues/${number}`,
          ...(parent === undefined ? {} : { parent_issue_url: `https://api.github.com/repos/${REPO}/issues/${parent}` })
        }))
    const failed = { code: 1, err: 'gh: Server Error (HTTP 500)' }
    const at = `^api repos/${REPO}`
    const rules = [
      ...(unreadable === 'releases' ? [{ on: `${at}/milestones`, ...failed }] : []),
      ...(unreadable === 'tickets' ? [{ on: `${at}/issues\\?milestone=`, ...failed }] : []),
      ...['open', 'closed', 'all'].map((wanted) => ({ on: `${at}/milestones\\?state=${wanted}&`, out: milestones.filter((entry) => wanted === 'all' || entry.state === wanted) })),
      ...releases.flatMap(({ name }) => [
        { on: `${at}/milestones/${numberOf(name)} `, out: { open_issues: open(name).length } },
        { on: `${at}/issues\\?milestone=${numberOf(name)}&state=open&`, out: open(name) }
      ]),
      ...Object.entries(tickets).flatMap(([number, { release, labels = [] }]) => [
        { on: `${at}/issues/${number} `, out: { milestone: release === undefined ? null : { title: release } } },
        { on: `^issue view ${number} --json labels`, out: { labels: labels.map((name) => ({ name })) } }
      ])
    ]
    writeFileSync(state, JSON.stringify({ prs: [], rules }))
    const { statuses, issueTypes } = manifestOf('solo').workflow
    writeFileSync(path.join(dir, '.saasfoundry.json'), manifestWith({ tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', statuses, issueTypes }, workflow))
  }
  const env = async (): Promise<NodeJS.ProcessEnv> => ({
    PATH: `${bin}:${process.env.PATH}`,
    SF_GH_STATE: state,
    SF_CALLS: path.join(root, 'calls'),
    SF_CACHE_DIR: path.join(root, 'cache')
  })
  return { name: 'GitHub', repo, id: String, put, ...runnersOf(dir, env), cleanup: async () => rmSync(root, { recursive: true, force: true }) }
}

export async function jiraBoard(kind: Kind = 'team-managed'): Promise<JiraBoard> {
  const sandbox = await buildSandbox()
  const repo = projectIn('Jira', sandbox.project, sandbox.bin)
  const [state, calls] = [path.join(sandbox.dir, 'gh.json'), path.join(sandbox.dir, 'calls')]
  const setPulls = (prs: FakePr[], diffs: Record<number, string> = {}): void =>
    writeFileSync(state, JSON.stringify({ prs, rules: Object.entries(diffs).map(([number, out]) => ({ on: `^pr diff ${number}$`, out })) }))
  setPulls([])
  let site = siteOf(kind, 'solo')
  const put = ({ releases, tickets, unreadable }: World, workflow: Record<string, unknown> = {}): void => {
    const jira = manifestOf('solo').workflow.jira!
    const versionOf = (name: string): string => String(101 + releases.findIndex((release) => release.name === name))
    site = siteOf(kind, 'solo')
    site.versions = releases.map(({ name, due, closed = false }) => ({ id: versionOf(name), name, archived: false, released: closed, ...(due ? { releaseDate: due } : {}) }))
    for (const [number, { title, status, release, parent, labels = [], epic, indexed }] of Object.entries(tickets)) {
      site.issues[`PROJ-${number}`] = {
        summary: title,
        status: jira.statuses[status].id,
        // A child of anything but an Epic is a sub-task
        type: parent !== undefined && !tickets[parent].epic ? jira.subtaskType.id : jira.types[epic ? 'sf-epic' : 'sf-story'].id,
        labels,
        properties: { 'sf.workflow': { status, at: '2026-12-26T10:00:00Z', by: 'workflow-cli' } },
        ...(release === undefined ? {} : { fixVersions: [versionOf(release)] }),
        ...(parent === undefined ? {} : { parent: `PROJ-${parent}` })
      }
      if (indexed !== undefined) site.indexed[`PROJ-${number}`] = { status: jira.statuses[indexed].id }
    }
    if (unreadable === 'releases') site.answers = { 'GET /rest/api/3/project/PROJ/version': 500 }
    if (unreadable === 'tickets') site.answers = { 'POST /rest/api/3/search/jql': 500 }
    writeFileSync(path.join(sandbox.project, '.saasfoundry.json'), manifestWith({ ...manifestOf('solo').workflow }, workflow))
  }
  const env = async (): Promise<NodeJS.ProcessEnv> => ({ ...(await serveSite(sandbox, site)), SF_GH_STATE: state, SF_CALLS: calls, SF_CACHE_DIR: path.join(sandbox.dir, 'cache') })
  return {
    name: 'Jira',
    sandbox,
    repo,
    id: (ticket) => `PROJ-${ticket}`,
    site: () => site,
    gh: () =>
      existsSync(calls)
        ? readFileSync(calls, 'utf8')
            .split('\n')
            .filter((line) => line.startsWith('gh '))
        : [],
    setPulls,
    put,
    // No private value is in an argument, and no write the site did not allow was sent
    ...runnersOf(sandbox.project, env, () => void seen(sandbox)),
    cleanup: () => removeSandbox(sandbox)
  }
}

/** What a board printed, tickets written `12`, without the address of a GitHub issue, which a Jira ticket does not have. */
export const plain = (text: string): string => text.replace(new RegExp(`"https://github\\.com/${REPO}/issues/\\d+"`, 'g'), 'null').replace(/PROJ-(?=\d)|#(?=\d)/g, '')
