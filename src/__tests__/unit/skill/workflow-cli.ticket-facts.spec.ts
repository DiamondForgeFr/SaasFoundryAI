import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'fs'
import { mkdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

import { type BoardContract, declaredContract, stubDeclares } from '../../helpers/board-contract'
import { execFileSync } from '../../helpers/bounded-child'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

// #1439 — `workflow-cli.sh ticket-facts <ticket>`: the one read `sf workflow line move` makes of a ticket. The ticket tool is a shim that answers the verbs of the
// adapter, `gh` is a shim that answers the pull request lists and the diffs, and `git patch-id` is the real one: what is checked is the JSON the verb prints.

const sha = (seed: string): string => seed.repeat(40).slice(0, 40)
const DIFF = ['diff --git a/ticket.txt b/ticket.txt', 'new file mode 100644', 'index 0000000..e69de29', '--- /dev/null', '+++ b/ticket.txt', '@@ -0,0 +1 @@', '+the work', ''].join('\n')

interface Fixture {
  tool?: string
  /** What the adapter declares (#1503): the contract of the real GitHub adapter unless given. */
  contract?: BoardContract
  /** What `gh pr list --state open` prints. */
  open?: unknown[] | string
  /** What `gh pr list --state merged` prints. */
  merged?: unknown[] | string
  /** Pull requests whose `gh pr diff` fails. */
  noDiff?: number[]
  milestone?: string
  /** What `milestone of` exits with. */
  milestoneExit?: number
  children?: Array<{ number: number; title: string; status: string | null }>
  /** The labels of each ticket, by number. */
  labels?: Record<string, string[]>
  childMilestones?: Record<string, string>
  issueType?: string | null
  state?: string
}

interface Sandbox {
  dir: string
  env: NodeJS.ProcessEnv
  cleanup: () => Promise<void>
}

const pull = (number: number, head: string, base: string, over: Record<string, unknown> = {}) => ({
  number,
  title: `feat(#42): ${head}`,
  headRefName: head,
  baseRefName: base,
  isCrossRepository: false,
  isDraft: true,
  url: `https://github.com/example/lines/pull/${number}`,
  body: '',
  closingIssuesReferences: [],
  ...over
})

async function sandbox(fixture: Fixture = {}): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-facts-'))
  const tool = fixture.tool ?? 'github-projects'
  const toolDir = path.join(dir, `.claude/skills/sf-tool-${tool}`)
  const binDir = path.join(dir, 'bin')
  await mkdir(toolDir, { recursive: true })
  await mkdir(binDir, { recursive: true })
  await mkdir(path.join(dir, 'data'), { recursive: true })
  writeFileSync(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: { tool, projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop', prTargetBranch: 'develop', releaseBranch: 'master' }
    })
  )
  const data = (name: string, value: unknown): string => {
    const file = path.join(dir, 'data', name)
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
    return file
  }
  const issue = data('issue.json', { number: 42, title: 'Add the thing', state: fixture.state ?? 'OPEN', labels: ['complexity: medium'], boardStatus: 'In progress' })
  const open = data('open.json', fixture.open ?? [])
  const merged = data('merged.json', fixture.merged ?? [])
  const children = data('children.json', fixture.children ?? [])
  const diff = data('diff.txt', DIFF)
  const labels = Object.entries(fixture.labels ?? {})
    .map(([ticket, list]) => `    "${ticket}") printf '%s\\n' ${list.map((label) => `'${label}'`).join(' ')} ;;`)
    .join('\n')
  const childMilestones = Object.entries(fixture.childMilestones ?? {})
    .map(([ticket, title]) => `    "${ticket}") echo '${title}' ;;`)
    .join('\n')

  // the adapter: the verbs ticket-facts asks for
  const adapter = `#!/bin/bash
${stubDeclares(fixture.contract)}case "$1" in
  get-ticket) cat '${issue}' ;;
  milestone)
    [ "$2" = "of" ] || exit 9
    ${fixture.milestoneExit === undefined ? '' : `exit ${fixture.milestoneExit}`}
    case "$3" in
      "42") echo '${fixture.milestone ?? 'v1.8.0'}' ;;
${childMilestones}
      *) echo '' ;;
    esac ;;
  get-issue-type) ${fixture.issueType === null ? 'exit 1' : `echo '{"name":"${fixture.issueType ?? 'sf-task'}"}'`} ;;
  list-incomplete-children) cat '${children}' ;;
  get-labels)
    case "$2" in
${labels}
      *) ;;
    esac ;;
  *) echo "adapter shim: $*" >&2; exit 9 ;;
esac
`
  writeFileSync(path.join(toolDir, `${tool}-cli.sh`), adapter)
  chmodSync(path.join(toolDir, `${tool}-cli.sh`), 0o755)

  const noDiff = (fixture.noDiff ?? []).map((number) => `"${number}"`).join('|')
  const gh = `#!/bin/bash
case "$1 $2" in
  "pr list")
    case "$*" in
      *"--state open"*) ${typeof fixture.open === 'string' && fixture.open === 'FAIL' ? 'exit 1' : `cat '${open}'`} ;;
      *"--state merged"*) ${typeof fixture.merged === 'string' && fixture.merged === 'FAIL' ? 'exit 1' : `cat '${merged}'`} ;;
      *) exit 9 ;;
    esac ;;
  "pr diff")
    ${noDiff === '' ? '' : `case "$3" in ${noDiff}) exit 1 ;; esac`}
    cat '${diff}' ;;
  *) echo "gh shim: $*" >&2; exit 9 ;;
esac
`
  writeFileSync(path.join(binDir, 'gh'), gh)
  chmodSync(path.join(binDir, 'gh'), 0o755)
  return { dir, env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, SF_SKILL_NO_WARN: '1', NO_COLOR: '1' }, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

interface Run {
  stdout: string
  stderr: string
  code: number
}

const run = (box: Sandbox, args: string[]): Promise<Run> =>
  new Promise((resolve) => {
    execFile(BASH, [CLI, ...args], { cwd: box.dir, env: box.env }, (error, stdout, stderr) => resolve({ stdout, stderr, code: error ? Number((error as NodeJS.ErrnoException).code) || 1 : 0 }))
  })

const factsOf = async (box: Sandbox, ticket = '42') => {
  const res = await run(box, ['ticket-facts', ticket])
  expect({ code: res.code, stderr: res.stderr }).toEqual({ code: 0, stderr: '' })
  return JSON.parse(res.stdout)
}

describe('workflow-cli.sh ticket-facts (#1439)', () => {
  let box: Sandbox
  afterEach(async () => {
    await box.cleanup()
  })

  it('prints the ticket, its open and merged pull requests and its children as one JSON object', async () => {
    box = await sandbox({
      milestone: 'v1.8.0',
      open: [pull(60, 'feature/42-thing', 'milestone/1.8.0')],
      merged: [pull(50, 'feature/42-first', 'milestone/1.7.0', { mergedAt: '2026-12-10T09:00:00Z', mergeCommit: { oid: sha('e') } })],
      children: [{ number: 43, title: 'Child', status: 'In progress' }],
      labels: { '43': ['complexity: low', 'nature:bundled-pr'] },
      childMilestones: { '43': 'v1.7.0' }
    })
    const facts = await factsOf(box)
    expect(facts.ticket).toEqual({ number: '42', title: 'Add the thing', state: 'open', status: 'In progress', issueType: 'sf-task', milestone: 'v1.8.0', labels: ['complexity: medium'] })
    expect(facts.openPullRequests).toEqual([
      { number: 60, title: 'feat(#42): feature/42-thing', head: 'feature/42-thing', base: 'milestone/1.8.0', draft: true, crossRepository: false, url: 'https://github.com/example/lines/pull/60' }
    ])
    expect(facts.mergedPullRequests).toEqual([
      { number: 50, head: 'feature/42-first', base: 'milestone/1.7.0', mergedAt: '2026-12-10T09:00:00Z', mergeCommit: sha('e'), patchId: expect.stringMatching(/^[0-9a-f]{40}$/) }
    ])
    expect(facts.children).toEqual([{ number: '43', title: 'Child', status: 'In progress', bundled: true, milestone: 'v1.7.0' }])
  })

  it('lists no pull request of another ticket, and the ones that resolve the ticket from a branch of another name', async () => {
    box = await sandbox({
      open: [pull(61, 'feature/43-other', 'develop'), pull(62, 'dependabot/npm/x', 'develop', { body: 'Resolves #42' }), pull(63, 'feature/420-other', 'develop')]
    })
    const facts = await factsOf(box)
    expect(facts.openPullRequests.map((entry: { number: number }) => entry.number)).toEqual([62])
  })

  it('keeps the pull requests that follow the delivery naming, and only them when there are some', async () => {
    box = await sandbox({ open: [pull(60, 'feature/42-thing', 'develop'), pull(62, 'dependabot/npm/x', 'develop', { body: 'Resolves #42' })] })
    expect((await factsOf(box)).openPullRequests.map((entry: { number: number }) => entry.number)).toEqual([60])
  })

  it('orders the merged pull requests by the date they were merged, and drops one that has no merge commit', async () => {
    box = await sandbox({
      merged: [
        pull(52, 'feature/42-second', 'develop', { mergedAt: '2026-12-12T09:00:00Z', mergeCommit: { oid: sha('f') } }),
        pull(50, 'feature/42-first', 'develop', { mergedAt: '2026-12-10T09:00:00Z', mergeCommit: { oid: sha('e') } }),
        pull(51, 'feature/42-nothing', 'develop', { mergedAt: '2026-12-11T09:00:00Z', mergeCommit: null })
      ]
    })
    expect((await factsOf(box)).mergedPullRequests.map((entry: { number: number }) => entry.number)).toEqual([50, 52])
  })

  it('says a merged pull request has no patch id when its diff cannot be read, rather than dropping it', async () => {
    box = await sandbox({ merged: [pull(50, 'feature/42-first', 'develop', { mergedAt: '2026-12-10T09:00:00Z', mergeCommit: { oid: sha('e') } })], noDiff: [50] })
    expect((await factsOf(box)).mergedPullRequests[0]).toMatchObject({ number: 50, patchId: null })
  })

  it('reads a ticket with nothing yet: no pull request, no child, no milestone, a closed state', async () => {
    box = await sandbox({ milestone: '', state: 'CLOSED', issueType: null })
    const facts = await factsOf(box)
    expect(facts.ticket).toMatchObject({ state: 'closed', milestone: null, issueType: null })
    expect(facts).toMatchObject({ openPullRequests: [], mergedPullRequests: [], children: [] })
  })

  it('says a child that is not bundled is not, and a child with no milestone has none', async () => {
    box = await sandbox({ children: [{ number: 44, title: 'Own PR', status: null }], labels: { '44': ['nature:internal'] } })
    expect((await factsOf(box)).children).toEqual([{ number: '44', title: 'Own PR', status: null, bundled: false, milestone: null }])
  })

  it('prints nothing and exits 1 when a read fails: an empty answer would read as no pull request', async () => {
    box = await sandbox({ open: 'FAIL' })
    const res = await run(box, ['ticket-facts', '42'])
    expect(res).toMatchObject({ code: 1, stdout: '' })
    expect(res.stderr).toContain('the open pull requests could not be read')

    await box.cleanup()
    box = await sandbox({ merged: 'FAIL' })
    expect(await run(box, ['ticket-facts', '42'])).toMatchObject({ code: 1, stdout: '' })

    await box.cleanup()
    box = await sandbox({ open: 'not json' })
    const garbled = await run(box, ['ticket-facts', '42'])
    expect(garbled).toMatchObject({ code: 1, stdout: '' })
    expect(garbled.stderr).toContain('are not a list this command reads')

    await box.cleanup()
    box = await sandbox({ milestoneExit: 1 })
    const noMilestone = await run(box, ['ticket-facts', '42'])
    expect(noMilestone).toMatchObject({ code: 1, stdout: '' })
    expect(noMilestone.stderr).toContain('the milestone of #42 could not be read')
  })

  // `gh pr list --limit 1000` stops at 1000: a list that is full may not hold the old merged pull request of the ticket, and a ticket that reads as having none is
  // planned as "the milestone only" while its work sits on a line. A list that is full is a read that cannot tell.
  describe('a list of pull requests that reaches the limit of one read', () => {
    const others = (count: number, state: 'open' | 'merged') =>
      Array.from({ length: count }, (_, index) =>
        pull(2000 + index, `feature/${3000 + index}-other`, 'develop', state === 'merged' ? { mergedAt: '2026-11-10T09:00:00Z', mergeCommit: { oid: sha('e') } } : {})
      )

    it('reads 999 merged pull requests, one under the limit, as complete', async () => {
      box = await sandbox({ merged: [...others(998, 'merged'), pull(50, 'feature/42-first', 'develop', { mergedAt: '2026-12-10T09:00:00Z', mergeCommit: { oid: sha('e') } })] })
      expect((await factsOf(box)).mergedPullRequests.map((entry: { number: number }) => entry.number)).toEqual([50])
    })

    it('refuses, exit 1 and nothing on stdout, a full list of merged pull requests: the one of the ticket may be beyond it', async () => {
      box = await sandbox({ merged: [...others(999, 'merged'), pull(50, 'feature/42-first', 'develop', { mergedAt: '2026-12-10T09:00:00Z', mergeCommit: { oid: sha('e') } })] })
      const res = await run(box, ['ticket-facts', '42'])
      expect(res).toMatchObject({ code: 1, stdout: '' })
      expect(res.stderr).toContain('The merged pull requests of #42 cannot be told: the repository has 1000 or more, as many as one read takes')
    })

    it('refuses a full list of open pull requests the same way', async () => {
      box = await sandbox({ open: others(1000, 'open') })
      const res = await run(box, ['ticket-facts', '42'])
      expect(res).toMatchObject({ code: 1, stdout: '' })
      expect(res.stderr).toContain('The open pull requests of #42 cannot be told')
    })

    it('makes work-present say it cannot tell, exit 2, rather than that the ticket has no merged pull request', async () => {
      box = await sandbox({ merged: others(1000, 'merged') })
      execFileSync('git', ['init', '-q', '-b', 'develop'], { cwd: box.dir })
      const res = await run(box, ['work-present', '42', 'develop'])
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('The merged pull requests of #42 cannot be told: the repository has 1000 or more')
      expect(res.stdout).not.toContain('has no merged pull request')
    })
  })

  it('exits 2 for an adapter that has no ticket reads or no milestones', async () => {
    // an adapter that declares the required core (which holds the ticket reads) and no `milestone` capability
    box = await sandbox({ tool: 'jira', contract: declaredContract() })
    const res = await run(box, ['ticket-facts', '42'])
    expect(res).toMatchObject({ code: 2, stdout: '' })
    expect(res.stderr).toContain("The 'jira' adapter does not read tickets and milestones")
    expect(res.stderr).toContain("do not declare 'milestone'")
  })

  // `sf workflow line move` tells "this tool cannot" (exit 2) from "this read failed" (exit 1): an adapter that is never asked a command cannot answer it,
  // and reporting that as a failed read sends the developer after a network or an API error that is not there
  describe('an adapter that does not declare a command it reads (#1503)', () => {
    it('exits 2 and names get-ticket, rather than reporting that the ticket could not be read', async () => {
      box = await sandbox({ tool: 'jira', contract: declaredContract({ keep: ['milestone'] }) })

      const res = await run(box, ['ticket-facts', '42'])

      expect(res).toMatchObject({ code: 2, stdout: '' })
      expect(res.stderr).toContain("do not declare 'get-ticket'")
      expect(res.stderr).not.toContain('could not be read')
    })

    it.each(['get-labels', 'get-issue-type', 'list-incomplete-children'])('exits 2 and names %s, a core command the facts are read through', async (missing) => {
      box = await sandbox({ tool: 'jira', contract: declaredContract({ keep: ['milestone', 'ticket'], without: [missing] }) })

      const res = await run(box, ['ticket-facts', '42'])

      expect(res).toMatchObject({ code: 2, stdout: '' })
      expect(res.stderr).toContain(`does not declare '${missing}'`)
      expect(res.stderr).not.toContain('could not be read')
    })

    it('answers when it declares them all', async () => {
      box = await sandbox({ tool: 'jira', contract: declaredContract({ keep: ['milestone', 'ticket'] }) })

      expect((await run(box, ['ticket-facts', '42'])).code).toBe(0)
    })
  })

  it.each([
    ['no ticket', ['ticket-facts']],
    ['a ticket that is not a number', ['ticket-facts', 'abc']],
    ['a ticket that starts with zero', ['ticket-facts', '042']],
    ['two arguments', ['ticket-facts', '42', '43']]
  ])('refuses %s with its usage, and asks nothing', async (_name, args) => {
    box = await sandbox()
    const res = await run(box, args)
    expect(res).toMatchObject({ code: 1, stdout: '' })
    expect(res.stderr).toContain('Usage: workflow-cli.sh ticket-facts <ticket-number>')
  })

  it('is listed in the usage and among the commands', async () => {
    box = await sandbox()
    const usage = await run(box, [])
    expect(usage.stdout + usage.stderr).toContain('ticket-facts <ticket>')
    const unknown = await run(box, ['nonsense'])
    expect(unknown.stdout + unknown.stderr).toContain('work-present, content-behind, base-branch, ticket-facts, detect-complexity')
  })
})
