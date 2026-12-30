import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import path from 'path'
import { promisify } from 'util'

import { load } from 'js-yaml'

jest.mock('ora', () => () => {
  const spinner: Record<string, unknown> = { text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() }
  spinner.start = jest.fn(() => spinner)
  return spinner
})

import { execFileSync } from '../helpers/bounded-child'
import { generateProject, saveTemplate } from '../helpers/generated-project'
import { allowComments, allowMoves, buildSandbox, CLASSIC, expectNoPrivate, manifestOf, removeSandbox, type Sandbox, seen, serveSite, type Site, siteOf } from '../helpers/jira-site-stub'
import { sandboxGitEnv } from '../helpers/pushed-git-sandbox'

/**
 * The path a user takes with Jira (#1578, TC-BRD-019), with the built command and the scripts it installed: nothing is replaced but Jira, which is the stub
 * site, and GitHub, which is the `gh` double of the workflow specs.
 */
jest.setTimeout(300_000)

const execFileP = promisify(execFile)
const SF = path.resolve(__dirname, '../../../bin/sf.js')
const GH = path.resolve(__dirname, '../helpers/number-style-gh.cjs')
const REPO = 'FakeOrg/FakeRepo'
const TICKET = 'PROJ-12'
const BRANCH = `feature/${TICKET}-sample`
const SCRIPT = '.claude/skills/sf-workflow/workflow-cli.sh'
const LISTENER = '.github/workflows/pr-review-sync.yml'
const MAPPING = manifestOf('solo').workflow.jira!
const DELIVERY = { number: 100, title: `[${TICKET}] Sample`, headRefName: BRANCH, baseRefName: 'develop', body: `Resolves ${TICKET}`, isCrossRepository: false, closingIssuesReferences: [] }

interface Run {
  code: number
  text: string
  stdout: string
}

let s: Sandbox
let site: Site
beforeEach(async () => {
  s = await buildSandbox()
  site = siteOf('team-managed', 'solo')
  site.issues[TICKET] = { summary: 'Sample ticket', status: '10001', type: '10011', labels: ['complexity:low'], properties: {} }
  allowComments(allowMoves(site))
})
afterEach(() => removeSandbox(s))

const at = (...parts: string[]): string => path.join(s.project, ...parts)
const calls = (): string => (existsSync(path.join(s.dir, 'calls')) ? readFileSync(path.join(s.dir, 'calls'), 'utf8') : '')

/** Runs a program of the project in `folder`, on the site as it is now. What it prints, and what it starts, holds no private value. */
async function start(program: string, args: string[], folder: string, extra: Record<string, string> = {}, input = ''): Promise<Run> {
  const clean = Object.fromEntries(Object.entries(sandboxGitEnv()).filter(([name]) => !/^(ATLASSIAN|JIRA|SF|GITHUB)_|_proxy$/i.test(name)))
  const env = {
    ...clean,
    ...(await serveSite(s, site)),
    NO_COLOR: '1',
    SF_SKILL_NO_WARN: '1',
    SF_CACHE_DIR: path.join(s.dir, 'cache'),
    SF_CALLS: path.join(s.dir, 'calls'),
    SF_GH_STATE: path.join(s.dir, 'gh.json'),
    ...extra
  }
  const running = execFileP(program, args, { cwd: at(folder), env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
  running.child.stdin?.on('error', () => undefined)
  running.child.stdin?.end(input)
  const { code = 0, stdout, stderr } = await running.catch((error: { code?: number; stdout: string; stderr: string }) => ({ ...error, code: error.code ?? -1 })).then((run) => ({ code: 0, ...run }))
  expectNoPrivate(stdout + stderr)
  seen(s)
  return { code, stdout, text: stdout + stderr }
}
const sf = (...args: string[]): Promise<Run> => start(process.execPath, [SF, ...args], '')

/** The checkout `folder` is, on the ticket branch, with an origin whose URL names GitHub and is a folder here. */
function checkout(folder: string): (...args: string[]) => string {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: at(folder), env: sandboxGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const origin = path.join(s.dir, 'origin.git')
  const url = `https://github.com/${REPO}.git`
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', origin], { env: sandboxGitEnv() })
  git('init', '-q', '-b', 'develop')
  git('config', `url.${origin}.insteadOf`, url)
  git('remote', 'add', 'origin', url)
  git('add', '-A')
  git('commit', '-qm', 'chore: start')
  git('push', '-q', 'origin', 'develop')
  git('checkout', '-q', '-b', BRANCH)
  return git
}

/** The pull request GitHub holds, and the event a workflow of GitHub gives with it. */
function pullRequest(git: (...args: string[]) => string, merged: boolean): Record<string, string> {
  const [head, base] = [git('rev-parse', BRANCH), git('rev-parse', 'develop')]
  const oid = 'c'.repeat(40)
  const live = {
    ...DELIVERY,
    state: merged ? 'MERGED' : 'OPEN',
    isDraft: false,
    headRefOid: head,
    baseRefOid: base,
    mergedAt: merged ? '2026-12-26T10:00:00Z' : null,
    mergeCommit: merged ? { oid } : null,
    url: `https://github.com/${REPO}/pull/100`,
    headRepository: { name: 'FakeRepo' },
    headRepositoryOwner: { login: 'FakeOrg' }
  }
  writeFileSync(path.join(s.dir, 'gh.json'), JSON.stringify({ prs: [live], rules: [] }))
  const side = (ref: string, sha: string) => ({ ref, sha, repo: { full_name: REPO } })
  const event = {
    action: merged ? 'closed' : 'ready_for_review',
    number: 100,
    repository: { full_name: REPO, default_branch: 'main' },
    pull_request: {
      number: 100,
      title: DELIVERY.title,
      body: DELIVERY.body,
      state: merged ? 'closed' : 'open',
      draft: false,
      merged,
      merge_commit_sha: merged ? oid : null,
      head: side(BRANCH, head),
      base: side('develop', base)
    }
  }
  writeFileSync(path.join(s.dir, 'event.json'), JSON.stringify(event))
  return { GITHUB_REPOSITORY: REPO, GITHUB_EVENT_PATH: path.join(s.dir, 'event.json') }
}

/**
 * Runs the sync step of the listener the project holds, as GitHub does: its script from the YAML, in the shell GitHub gives it, with the values its `env` asks
 * for and nothing else of ours. An expression this does not know fails the test.
 */
async function listen(folder: string, event: Record<string, string>): Promise<Run> {
  const { jobs } = load(readFileSync(at(folder, LISTENER), 'utf8')) as { jobs: { 'sync-review': { steps: { env?: Record<string, string>; run?: string }[] } } }
  const { env: declared = {}, run = '' } = jobs['sync-review'].steps[1]
  const { number } = JSON.parse(readFileSync(event.GITHUB_EVENT_PATH, 'utf8')) as { number: number }
  const values: Record<string, string> = {
    'github.token': 'gh-token',
    'github.event.pull_request.number': String(number),
    // A secret that is not set is an empty text
    'secrets.ATLASSIAN_CLOUD_ID': '',
    ...Object.fromEntries(Object.entries(CLASSIC).map(([name, value]) => [`secrets.${name}`, value]))
  }
  const env = Object.fromEntries(
    Object.entries(declared).map(([name, expression]) => {
      const inner = /^\$\{\{ (.*) \}\}$/.exec(expression)?.[1] ?? ''
      expect(Object.keys(values)).toContain(inner)
      return [name, values[inner]]
    })
  )
  const unset = Object.fromEntries(Object.keys(CLASSIC).map((name) => [name, '']))
  const step = path.join(s.dir, 'step.sh')
  writeFileSync(step, run)
  return start('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', step], folder, { ...unset, ...event, ...env })
}

async function project(structure: 'cli' | 'monorepo' | 'multirepo'): Promise<void> {
  if (structure !== 'cli') return generateProject(s.dir, s.project, structure)
  const { statuses, issueTypes } = manifestOf('solo').workflow
  const workflow = { tool: 'github-projects', template: 'SaaSFoundry AI Workflow', workingBranch: 'develop', prTargetBranch: 'develop', statuses, issueTypes }
  writeFileSync(at('.saasfoundry.json'), JSON.stringify({ version: '1.6.0', structure, projectName: 'acme', mainBranch: 'main', workflow }))
  writeFileSync(at('AGENTS.md'), '# acme\n')
}

describe.each([
  ['a single project', 'cli', '', 'by hand'],
  ['a single project', 'cli', '', 'by the syncs'],
  ['a monorepo', 'monorepo', '', 'by hand'],
  ['an app of a multirepo project', 'multirepo', 'apps/acme-api', 'by the syncs']
] as const)('%s on Jira (%s, %s), its pull request followed %s', (_name, structure, folder, followed) => {
  it('is set up, checked, and takes a ticket from Backlog to Done', async () => {
    await project(structure)
    const home = path.join(s.dir, 'home')
    saveTemplate(home, 'jira', 'SaaSFoundry Solo')
    writeFileSync(path.join(home, 'mapping.json'), JSON.stringify(MAPPING))
    writeFileSync(path.join(s.bin, 'gh'), `#!/bin/bash\nexec "${process.execPath}" "${GH}" "$@"\n`)
    chmodSync(path.join(s.bin, 'gh'), 0o755)
    writeFileSync(path.join(s.dir, 'gh.json'), JSON.stringify({ prs: [], rules: [] }))

    const listened = followed === 'by the syncs' ? ['--pr-listener'] : []
    const used = await sf('workflow', 'use', 'with-jira', '--project-key', 'PROJ', '--mapping', path.join(home, 'mapping.json'), ...listened)
    // A generated project keeps the job of GitHub Projects it came with, unless the option was given
    const job = existsSync(at(folder, LISTENER)) ? readFileSync(at(folder, LISTENER), 'utf8') : ''
    expect(job.includes('secrets.ATLASSIAN_API_TOKEN')).toBe(listened.length > 0)
    expect(used.text).toContain('✅ Workflow template "with-jira" applied')
    expect(used.code).toBe(0)
    const checks = JSON.parse((await sf('status', '--json', '--no-network')).stdout).preconditions as { name: string; status: string }[]
    expect(checks.filter(({ name }) => ['workflow', 'jira-site'].includes(name)).map(({ name, status }) => [name, status])).toEqual([
      ['workflow', 'ok'],
      ['jira-site', 'ok']
    ])
    expect((await sf('workflow', 'validate')).code).toBe(0)

    const git = checkout(folder)
    const cli = (args: string[], env = {}, input = ''): Promise<Run> => start('/bin/bash', [SCRIPT, ...args], folder, env, input)
    const held = (): unknown[] => [site.issues[TICKET].status, (site.issues[TICKET].properties['sf.workflow'] as { status?: string } | undefined)?.status]
    const move = async (target: string, status: string): Promise<void> => {
      const moved = await cli(['update-status', TICKET, target])
      expect([moved.code, target, held(), moved.code === 0 ? '' : moved.text]).toEqual([0, target, [MAPPING.statuses[status].id, status], ''])
    }

    expect(await cli(['status', TICKET])).toMatchObject({ code: 0, text: expect.stringContaining('is currently in status: Backlog') })
    expect(await cli(['next', TICKET])).toMatchObject({ code: 0, text: expect.stringContaining('Next: In Progress') })
    await move('In progress', 'In Progress')

    mkdirSync(at(folder, 'src'), { recursive: true })
    writeFileSync(at(folder, 'src/sample.txt'), 'sample\n')
    // Nothing is tested that is not pushed
    const early = await cli(['update-status', TICKET, 'AI testing'])
    expect([early.code, held()[1]]).toEqual([2, 'In Progress'])
    git('add', '-A')
    git('commit', '-qm', `feat(${TICKET}): sample`)
    git('push', '-q', '-u', 'origin', BRANCH)

    const created = await cli(['create-pr', TICKET, '--draft'])
    expect([created.code, created.code === 0 ? '' : created.text]).toEqual([0, ''])
    expect(calls()).toMatch(new RegExp(`^gh pr create .*${TICKET}.*Sample ticket`, 'm'))
    expect(calls()).toContain(`Resolves ${TICKET}`)
    if (followed === 'by the syncs') {
      // An automation of Jira saw the merge first and took the ticket to Done: nothing the run says may confirm that move, which skips the tests and the review
      const github = readFileSync(path.join(s.dir, 'gh.json'), 'utf8')
      const from = site.issues[TICKET].status
      site.issues[TICKET].status = MAPPING.statuses['Done'].id
      const refused = await listen(folder, pullRequest(git, true))
      expect([refused.code === 0, held()]).toEqual([false, [MAPPING.statuses['Done'].id, 'In Progress']])
      expect(refused.text).toContain('was moved outside the workflow')
      expect(refused.text).toMatch(/update-status PROJ-\d+ "In Progress"/i)
      expect(refused.text).not.toMatch(/update-status \S+ "?Done/i)
      expect(refused.text).toContain('Follow them, then run this job again.')
      site.issues[TICKET].status = from
      writeFileSync(path.join(s.dir, 'gh.json'), github)
    }
    await move('AI testing', 'AI Testing')
    const reported = await cli(['comment', TICKET, '-'], {}, '## Test report\n\n- unit: green\n')
    expect([reported.code, site.issues[TICKET].comments?.length]).toEqual([0, 1])

    // No pull request, no review
    expect((await cli(['update-status', TICKET, 'In review'])).code).toBe(2)
    for (const [target, status, merged] of [
      ['In review', 'In Review', false],
      ['Done', 'Done', true]
    ] as const) {
      const event = pullRequest(git, merged)
      if (followed === 'by hand') await move(target, status)
      else {
        // The step of the job itself, as the project got it. A token Jira refuses moves nothing, and the run says how to finish
        const before = held()
        site.answers = { 'GET /rest/api/3/issue/': { status: 401, body: {} } }
        const failed = await listen(folder, event)
        site.answers = {}
        expect([failed.code === 0, held()]).toEqual([false, before])
        expect(failed.text).toContain(`::error::The ticket of pull request #100 may not have moved`)
        expect(failed.text).toContain('Follow them, then run this job again.')
        const synced = await listen(folder, event)
        expect([synced.code, held(), synced.code === 0 ? '' : synced.text]).toEqual([0, [MAPPING.statuses[status].id, status], ''])
        for (const run of [failed, synced]) expect(run.text).not.toMatch(/Sample ticket|gh-token/)
      }
    }
    const done = await cli(['next', TICKET])
    expect(done.text).toContain('Workflow complete')
    expect(done.text).not.toMatch(/outside the workflow|guarded move/)
  })
})
