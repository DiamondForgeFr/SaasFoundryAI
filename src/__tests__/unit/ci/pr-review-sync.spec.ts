import { readFileSync } from 'fs'
import { resolve } from 'path'
import { load } from 'js-yaml'

const ROOT = resolve(__dirname, '../../../..')

describe('PR review board synchronization workflow', () => {
  const source = readFileSync(resolve(ROOT, 'scaffolds/skills-templates/workflow/github/pr-review-sync.yml'), 'utf8')
  const workflow = load(source) as {
    on: Record<string, { types: string[] }>
    permissions: Record<string, string>
    jobs: { 'sync-review': { if: string; steps: { uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; run?: string }[] } }
  }
  it('ships the same listener in dogfood and generated projects', () => {
    expect(readFileSync(resolve(ROOT, '.github/workflows/pr-review-sync.yml'), 'utf8')).toBe(source)
    // #876 — a PR opened ready for review never emits ready_for_review.
    // #845 — and a merge into the PR target moves the ticket to Done.
    expect(workflow.on).toEqual({ pull_request: { types: ['opened', 'reopened', 'ready_for_review', 'closed'] } })
  })
  it('never listens to pull_request_target, which GitHub blocks by default in public repositories (#1409)', () => {
    expect(Object.keys(workflow.on)).not.toContain('pull_request_target')
    expect(source).not.toMatch(/^\s*pull_request_target:/m)
  })
  it('runs only for branches of this repository, never for Dependabot, and never persists a credential', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' })
    const job = workflow.jobs['sync-review']
    expect(job.if).toBe(
      "github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]' && (github.event.action == 'closed' && github.event.pull_request.merged == true || github.event.action != 'closed' && github.event.pull_request.draft == false)"
    )
    const checkout = job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'))
    expect(checkout).toHaveLength(1)
    // The pull request merged into its target (#808: an RC PR runs the RC's CLI, not its target's),
    // and once merged the commit the target branch received.
    expect(checkout[0].with).toEqual({
      ref: '${{ github.event.pull_request.merged && github.event.pull_request.merge_commit_sha || github.sha }}',
      'persist-credentials': false
    })
    expect(source).not.toContain('github.workflow_sha')
    expect(checkout[0].env).toBeUndefined()
  })
  it('passes event data as arguments, requires the dedicated token and delegates to the guarded CLI', () => {
    const steps = workflow.jobs['sync-review'].steps.filter((step) => step.run)
    expect(steps).toHaveLength(1)
    expect(steps[0].env).toEqual({ GH_TOKEN: '${{ secrets.SF_PROJECTS_TOKEN }}', PR_NUMBER: '${{ github.event.pull_request.number }}' })
    expect(steps[0].run).not.toContain('${{')
    expect(steps[0].run).toContain('[[ -z "$GH_TOKEN" ]]')
    expect(steps[0].run).toContain('workflow-cli.sh sync-pr-review "$PR_NUMBER"')
    expect(steps[0].run).not.toMatch(/npm |eval |gh api/)
  })
})
