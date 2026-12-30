import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { load } from 'js-yaml'

import { spawnSync } from '../../helpers/bounded-child'

const TEMPLATES = resolve(__dirname, '../../../../scaffolds/skills-templates/workflow/github')
const NOT_LISTED = 'a key no template has yet'

interface Step {
  name?: string
  uses?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
  shell?: string
  run?: string
}
interface Workflow {
  permissions: Record<string, string>
  jobs: { 'sync-review': { steps: Step[]; env?: unknown; permissions?: unknown } & Record<string, unknown> }
}
const read = (name: string): string => readFileSync(join(TEMPLATES, name), 'utf8')
const jiraText = read('pr-review-sync.jira.yml')
const [github, jira] = [read('pr-review-sync.yml'), jiraText].map((text) => load(text) as Workflow)
const syncOf = (workflow: Workflow): Step => workflow.jobs['sync-review'].steps[1]

/** The listener of a Jira project (#1582): the one of GitHub Projects, but for its permissions, its secrets and its script. */
describe('the review listener for Jira', () => {
  it('is the GitHub one, part by part, but for the permissions and the sync step', () => {
    const { permissions: ofGithub, jobs: githubJobs, ...githubRest } = github
    const { permissions: ofJira, jobs: jiraJobs, ...jiraRest } = jira
    expect(jiraRest).toEqual(githubRest)
    expect([Object.keys(jiraJobs), Object.keys(githubJobs)]).toEqual([['sync-review'], ['sync-review']])
    const { steps: jiraSteps, ...jiraJob } = jiraJobs['sync-review']
    const { steps: githubSteps, ...githubJob } = githubJobs['sync-review']
    expect(jiraJob).toEqual(githubJob)
    expect([jiraSteps.length, githubSteps.length]).toEqual([2, 2])
    expect(jiraSteps[0]).toEqual(githubSteps[0])
    const shared = (step: Step) => ({ ...step, env: undefined, run: undefined })
    expect(shared(jiraSteps[1])).toEqual(shared(githubSteps[1]))
    // The step that syncs runs the same command in both
    const command = 'bash .claude/skills/sf-workflow/workflow-cli.sh sync-pr-review "$PR_NUMBER"'
    for (const workflow of [github, jira]) expect(syncOf(workflow).run!.split(command)).toHaveLength(2)
    expect(syncOf(jira).env!.PR_NUMBER).toBe(syncOf(github).env!.PR_NUMBER)
    expect(ofGithub).toEqual({ contents: 'read' })
    expect(ofJira).toEqual({ contents: 'read', 'pull-requests': 'read', issues: 'read' })
  })

  it('gives the secrets to the step that syncs, and to nothing else', () => {
    expect(syncOf(jira).env).toEqual({
      GH_TOKEN: '${{ github.token }}',
      ATLASSIAN_SITE: '${{ secrets.ATLASSIAN_SITE }}',
      ATLASSIAN_EMAIL: '${{ secrets.ATLASSIAN_EMAIL }}',
      ATLASSIAN_API_TOKEN: '${{ secrets.ATLASSIAN_API_TOKEN }}',
      ATLASSIAN_CLOUD_ID: '${{ secrets.ATLASSIAN_CLOUD_ID }}',
      PR_NUMBER: '${{ github.event.pull_request.number }}',
      TARGET_STATUS: "${{ github.event.action == 'closed' && 'Done' || 'In review' }}"
    })
    const outside = structuredClone(jira)
    outside.jobs['sync-review'].steps[1].env = {}
    expect(JSON.stringify(outside)).not.toMatch(/secrets\./)
    expect(jiraText).not.toContain('SF_PROJECTS_TOKEN')
  })

  it('runs for no pull request of a fork or of Dependabot', () => {
    const condition = String(jira.jobs['sync-review'].if ?? NOT_LISTED)
    expect(condition).toMatch(/^github\.event\.pull_request\.head\.repo\.full_name == github\.repository && github\.event\.pull_request\.user\.login != 'dependabot\[bot\]' && \(/)
  })
})

describe('the script of its sync step', () => {
  const script = syncOf(jira).run!
  const VALUES = { ATLASSIAN_SITE: 'value-of-site', ATLASSIAN_EMAIL: 'value-of-email', ATLASSIAN_API_TOKEN: 'value-of-token', ATLASSIAN_CLOUD_ID: 'value-of-cloud' }
  let dir: string
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'sf-listener-step-'))))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** As GitHub starts it: a secret that is not set is an empty text. The sync is a stub that says it ran. */
  function run(secrets: Partial<typeof VALUES>, syncExit = 0, target = 'Done') {
    mkdirSync(join(dir, '.claude/skills/sf-workflow'), { recursive: true })
    writeFileSync(join(dir, '.claude/skills/sf-workflow/workflow-cli.sh'), `echo "SYNC $*"\nexit ${syncExit}\n`)
    writeFileSync(join(dir, 'step.sh'), script)
    const empty = Object.fromEntries(Object.keys(VALUES).map((name) => [name, '']))
    const { status, stdout, stderr } = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', 'step.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GH_TOKEN: 'value-of-gh', PR_NUMBER: '45', TARGET_STATUS: target, ...empty, ...secrets }
    })
    expect(stdout + stderr).not.toContain('value-of')
    return { status, text: stdout + stderr }
  }
  const only = (...names: (keyof typeof VALUES)[]): Partial<typeof VALUES> => Object.fromEntries(names.map((name) => [name, VALUES[name]]))
  const EITHER = 'ATLASSIAN_CLOUD_ID for a scoped token or ATLASSIAN_SITE for a classic one'

  it.each<[string, Partial<typeof VALUES>, string]>([
    ['the email', only('ATLASSIAN_API_TOKEN', 'ATLASSIAN_CLOUD_ID'), 'ATLASSIAN_EMAIL'],
    ['the token', only('ATLASSIAN_EMAIL', 'ATLASSIAN_SITE'), 'ATLASSIAN_API_TOKEN'],
    ['the cloud id and the site', only('ATLASSIAN_EMAIL', 'ATLASSIAN_API_TOKEN'), EITHER],
    ['all of them', {}, `ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN, ${EITHER}`]
  ])('exits 1 without %s, names what is missing and only that, and starts nothing', (_name, secrets, missing) => {
    const { status, text } = run(secrets, 2)
    expect(status).toBe(1)
    expect(text).toContain(`::error::These Actions secrets are not set: ${missing}. No ticket moved.`)
    expect(text).not.toContain('SYNC')
  })

  it.each([
    ['a scoped token', only('ATLASSIAN_EMAIL', 'ATLASSIAN_API_TOKEN', 'ATLASSIAN_CLOUD_ID')],
    ['a classic token', only('ATLASSIAN_EMAIL', 'ATLASSIAN_API_TOKEN', 'ATLASSIAN_SITE')]
  ])('runs the sync once with %s, and adds nothing when it passes', (_name, secrets) => {
    expect(run(secrets)).toEqual({ status: 0, text: 'SYNC sync-pr-review 45\n' })
  })

  it.each([
    [1, 'Done'],
    [2, 'In review']
  ])('keeps exit %i of the sync, and says how to finish the move to %s', (exit, target) => {
    const { status, text } = run(VALUES, exit, target)
    expect(status).toBe(exit)
    expect(text).toContain(`::error::The ticket of pull request #45 may not have moved`)
    expect(text).toContain(`workflow-cli.sh update-status <ticket> "${target}"`)
  })
})
