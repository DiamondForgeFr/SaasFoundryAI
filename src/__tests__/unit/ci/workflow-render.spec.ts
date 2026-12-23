import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { load } from 'js-yaml'

import { installImpactValidation, impactValidationPlaceholders, readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import { GITHUB_ONLY_PLAN, type CiWorkflowPlan } from '../../../ci/workflow-plan'
import { placedValues, renderWorkflowTemplate } from '../../../ci/workflow-render'
import { substitutePlaceholdersInFiles } from '../../../utils'
import { spawnSync } from '../../helpers/bounded-child'

// #1419 (FR-CIP-005) — the workflow template rendered for a plan. The legacy render (nothing placed) is the workflow of every project before the
// placement existed, byte for byte; the placed render keeps the validation of a kind on GitHub only where the plan puts it there.

const LEGACY_FIXTURE = path.join(__dirname, 'fixtures/test.workflow.legacy.yml')

const LOCAL: CiWorkflowPlan = {
  places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'elsewhere', resource: 'local' }, release: { type: 'github' } },
  localStatuses: ['AI testing / Local CI']
}
const RUNNER: CiWorkflowPlan = {
  places: { prReady: { type: 'runner', label: 'build-box' }, nightly: { type: 'runner', label: 'build-box' }, release: { type: 'github' } },
  localStatuses: []
}
const MIXED: CiWorkflowPlan = {
  places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'runner', label: 'build-box' }, release: { type: 'github' } },
  localStatuses: ['local-lint', 'local-unit']
}

interface Step {
  id?: string
  name?: string
  run?: string
  env?: Record<string, string>
  uses?: string
  with?: { script?: string }
}
interface Job {
  name: string
  needs?: string | string[]
  if?: string
  'runs-on': string
  permissions?: Record<string, string>
  outputs?: Record<string, string>
  steps: Step[]
}
const parse = (text: string) => load(text) as { jobs: Record<string, Job> }

let template: string
beforeAll(async () => {
  template = await readValidationWorkflowTemplate()
})

const render = (plan?: CiWorkflowPlan) => renderValidationWorkflow(template, { profile: 'monorepo', mainBranch: 'master', workingBranch: 'develop', plan })

describe('the legacy render: what every project had before the placement existed', () => {
  it('is, byte for byte, the template as it was before the markers', async () => {
    expect(renderWorkflowTemplate(template)).toBe(await readFile(LEGACY_FIXTURE, 'utf8'))
  })

  it('is the same for a plan that leaves every kind on GitHub-hosted runners', () => {
    expect(renderWorkflowTemplate(template, GITHUB_ONLY_PLAN)).toBe(renderWorkflowTemplate(template))
  })

  it('leaves no marker and no baked placeholder behind', () => {
    expect(renderWorkflowTemplate(template)).not.toMatch(/@ci:|\{\{CI_(?:PLACE|RUNS_ON|LOCAL)/)
  })

  it('is what the builders write: sf new, sf update and sf ci generate agree on a project that chose nothing', async () => {
    const target = await mkdtemp(path.join(tmpdir(), 'sf-legacy-render-'))
    try {
      await writeFile(path.join(target, 'package.json'), `${JSON.stringify({ name: 'fixture', scripts: {} })}\n`)
      await installImpactValidation(target, 'monorepo')
      const file = path.join(target, '.github/workflows/test.yml')
      await substitutePlaceholdersInFiles([file], { MAIN_BRANCH: 'master', CI_PR_BRANCHES: 'develop, master', ...impactValidationPlaceholders('master', 'develop') })
      expect(await readFile(file, 'utf8')).toBe(render())
      expect(await readFile(file, 'utf8')).toBe(render(GITHUB_ONLY_PLAN))
    } finally {
      await rm(target, { recursive: true, force: true })
    }
  })

  it('still reads as a workflow when the markers are in it: the template is YAML as it is', () => {
    const raw = load(template.replaceAll('{{VALIDATION_PROFILE}}', 'monorepo').replace(/\{\{[A-Z_]+_JSON\}\}/g, '[]')) as { jobs: Record<string, unknown> }
    expect(Object.keys(raw.jobs)).toEqual(expect.arrayContaining(['classify', 'validate', 'lifecycle', 'required_gate', 'validation_result']))
  })
})

describe('the placed render', () => {
  it('leaves no marker and no placeholder behind', () => {
    // (the expressions of GitHub open with "${{ ", the placeholders of the template with "{{" and a name)
    for (const plan of [LOCAL, RUNNER, MIXED]) expect(render(plan)).not.toMatch(/@ci:|\{\{(?:CI|VALIDATION)_/)
  })

  it('keeps the jobs of the legacy render and adds the one that waits for the local statuses', () => {
    const jobs = parse(render(LOCAL)).jobs
    expect(Object.keys(jobs)).toEqual(['classify', 'validate', 'lifecycle', 'local_statuses', 'required_gate', 'validation_result'])
    expect(Object.keys(parse(render()).jobs)).toEqual(['classify', 'validate', 'lifecycle', 'required_gate', 'validation_result'])
  })

  it('makes the verdict wait for the local statuses, and leaves the required gate untouched', () => {
    const jobs = parse(render(LOCAL)).jobs
    expect(jobs.validation_result.needs).toEqual(['classify', 'validate', 'lifecycle', 'local_statuses'])
    expect(jobs.validation_result.name).toBe('CI / Validation result')
    expect(jobs.required_gate).toEqual(parse(render()).jobs.required_gate)
    expect(jobs.required_gate.needs).toBeUndefined()
  })

  it('runs the heavy jobs where the placement says, and everything else on GitHub-hosted runners', () => {
    const jobs = parse(render(RUNNER)).jobs
    expect(jobs.validate['runs-on']).toBe('${{ fromJSON(needs.classify.outputs.runs_on) }}')
    expect(jobs.lifecycle['runs-on']).toBe('${{ fromJSON(needs.classify.outputs.runs_on) }}')
    for (const name of ['classify', 'local_statuses', 'required_gate', 'validation_result']) if (jobs[name]) expect(jobs[name]['runs-on']).toBe('ubuntu-latest')
  })

  it('never reads a fork pull request from the placement: the place step decides, and falls back to GitHub-hosted runners', () => {
    const place = parse(render(RUNNER)).jobs.classify.steps.find((step) => step.id === 'place')
    expect(place?.run).toContain('"$PR_HEAD_REPO" != "$REPOSITORY"')
    expect(place?.run).toContain('"$PR_HEAD_FORK" != "false"')
    expect(place?.env?.PR_HEAD_FORK).toBe('${{ github.event.pull_request.head.repo.fork }}')
    expect(place?.env?.PR_HEAD_REPO).toBe('${{ github.event.pull_request.head.repo.full_name }}')
  })

  it('only classifies on GitHub-hosted runners, so no code of a pull request is read on a lent machine by it', () => {
    expect(parse(render(RUNNER)).jobs.classify['runs-on']).toBe('ubuntu-latest')
  })

  it('forces the lanes off for work placed on this computer, so that the jobs and the verdict agree', () => {
    const outputs = parse(render(LOCAL)).jobs.classify.outputs ?? {}
    for (const lane of ['guards', 'docs', 'frontend', 'backend', 'shared', 'harness_scaffold', 'lifecycle'])
      expect(outputs[lane]).toBe(`\${{ steps.place.outputs.where == 'local' && 'false' || steps.classify.outputs.${lane} }}`)
    expect(outputs.where).toBe('${{ steps.place.outputs.where }}')
    expect(outputs.runs_on).toBe('${{ steps.place.outputs.runs_on }}')
  })

  it('has the classifier read the deferral the place step gives', () => {
    const classify = parse(render(LOCAL)).jobs.classify.steps.find((step) => step.id === 'classify')
    expect(classify?.env?.DEFERRED).toBe('${{ steps.place.outputs.deferred }}')
  })

  it('waits for the statuses of the plan, with the read permission and nothing else', () => {
    const job = parse(render(MIXED)).jobs.local_statuses
    expect(job.if).toBe("needs.classify.outputs.execute == 'true' && needs.classify.outputs.where == 'local'")
    expect(job.permissions).toEqual({ statuses: 'read' })
    expect(JSON.parse(job.steps[0].env?.REQUIRED_STATUSES ?? 'null')).toEqual(['local-lint', 'local-unit'])
    expect(job.steps[0].env?.HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}')
  })

  it('bakes the place and the machine of each kind into single-quoted strings', () => {
    expect(placedValues(MIXED)).toEqual({
      CI_LOCAL_STATUSES_JSON: '["local-lint","local-unit"]',
      CI_PLACE_PR_READY: 'local',
      CI_RUNS_ON_PR_READY: '"ubuntu-latest"',
      CI_PLACE_NIGHTLY: 'runner',
      CI_RUNS_ON_NIGHTLY: '["self-hosted","build-box"]',
      CI_PLACE_RELEASE: 'github',
      CI_RUNS_ON_RELEASE: '"ubuntu-latest"'
    })
    const env = parse(render(MIXED)).jobs.classify.steps.find((step) => step.id === 'place')?.env
    expect(env?.RUNS_ON_NIGHTLY).toBe('["self-hosted","build-box"]')
    expect(env?.PLACE_PR_READY).toBe('local')
  })

  it('refuses a value that cannot be written inside a single-quoted string', () => {
    const quote: CiWorkflowPlan = { ...LOCAL, localStatuses: ["it's"] }
    expect(() => renderWorkflowTemplate(template, quote)).toThrow('CI_LOCAL_STATUSES_JSON cannot be written')
  })

  // #1420: `runs-on: [self-hosted, linux]` goes to any self-hosted runner of that system, so a label GitHub gives to runners is never written as the machine
  it.each(['linux', 'Linux', 'self-hosted', 'macOS', 'x64', 'arm64', 'ubuntu-latest', 'macos-15', 'windows-2025', 'macos-latest', 'xcode-27'])(
    'never writes the label %s as the machine of a self-hosted runner',
    (label) => {
      const plan: CiWorkflowPlan = { ...RUNNER, places: { ...RUNNER.places, prReady: { type: 'runner', label } } }
      expect(() => placedValues(plan)).toThrow('GitHub gives to runners')
      expect(() => renderWorkflowTemplate(template, plan)).toThrow('GitHub gives to runners')
    }
  )

  it.each(['macos-mini', 'ubuntu-box', 'windows-laptop'])('writes the label %s, an ordinary name of a machine that starts like a name of GitHub', (label) => {
    const plan: CiWorkflowPlan = { ...RUNNER, places: { ...RUNNER.places, prReady: { type: 'runner', label } } }
    expect(placedValues(plan).CI_RUNS_ON_PR_READY).toBe(JSON.stringify(['self-hosted', label]))
  })
})

describe('the markers of the template', () => {
  it.each([
    ['a block that is never closed', '# @ci:placed\nx'],
    ['a block that closes without opening', 'x\n# @ci:end'],
    ['a block inside a block', '# @ci:placed\n# @ci:placed\n# @ci:end\n# @ci:end']
  ])('refuses %s', (_name, text) => {
    expect(() => renderWorkflowTemplate(text, LOCAL)).toThrow(/placed block/)
  })

  it('swaps a line in the placed render only, at the same indentation, and drops a block of the legacy one', () => {
    const text = ['a:', '  b: 1 # @ci:swap b: 2', '  # @ci:placed', '  c: 3', '  # @ci:end', '  d: 4'].join('\n')
    expect(renderWorkflowTemplate(text)).toBe('a:\n  b: 1\n  d: 4')
    expect(renderWorkflowTemplate(text, LOCAL)).toBe('a:\n  b: 2\n  c: 3\n  d: 4')
  })

  it('refuses a placeholder the plan does not give', () => {
    expect(() => renderWorkflowTemplate("# @ci:placed\nx: '{{CI_PLACE_NOTHING}}'\n# @ci:end", LOCAL)).toThrow('which the plan does not give')
  })

  // #1423: a fragment written once and pasted where another job needs the very same lines, so that a check repeated in several jobs is never several copies
  describe('the copy and paste markers (#1423)', () => {
    const jobs = ['a:', '  # @ci:copy gate', '  - one', '  - two', '  # @ci:copy-end', 'b:', '  # @ci:runner', '  # @ci:paste gate', '  # @ci:end', '  - three'].join('\n')
    const COMMITTED: CiWorkflowPlan = { ...RUNNER, places: { ...RUNNER.places, prReady: { type: 'runner', label: 'build-box', commitment: { maxDiskGb: 40 } } } }

    it('pastes the lines of the copy where the paste stands, keeps the copy where it is, and leaves no marker', () => {
      const rendered = renderWorkflowTemplate(jobs, COMMITTED)
      expect(rendered).toBe('a:\n  - one\n  - two\nb:\n  - one\n  - two\n  - three')
      expect(rendered).not.toContain('@ci:')
    })

    it('filters a paste with the block it stands in: the render that has no such block has no pasted line', () => {
      expect(renderWorkflowTemplate(jobs)).toBe('a:\n  - one\n  - two\nb:\n  - three')
      expect(renderWorkflowTemplate(jobs, RUNNER)).toBe('a:\n  - one\n  - two\nb:\n  - three')
    })

    it('pastes a copy that stands before and after it, and one several times', () => {
      const text = ['# @ci:runner', '  # @ci:paste late', '# @ci:end', '  # @ci:copy late', '  x', '  # @ci:copy-end', '# @ci:runner', '  # @ci:paste late', '# @ci:end'].join('\n')
      expect(renderWorkflowTemplate(text, COMMITTED)).toBe('  x\n  x\n  x')
    })

    it('stays a document that a YAML reader accepts as it is: the markers are comments', () => {
      expect(load(jobs)).toEqual({ a: ['one', 'two'], b: ['three'] })
    })

    it.each([
      ['a copy that is never closed', '# @ci:copy x\ny', /leaves a copy open/],
      ['a copy that closes without opening', 'y\n# @ci:copy-end', /closes a copy that is not open/],
      ['a copy inside a copy', '# @ci:copy x\n# @ci:copy y\n# @ci:copy-end\n# @ci:copy-end', /copy inside a copy/],
      ['a name copied twice', '# @ci:copy x\n# @ci:copy-end\n# @ci:copy x\n# @ci:copy-end', /copies x twice/],
      ['a paste of a copy that does not exist', '# @ci:paste nothing', /pastes nothing, which it never copies/],
      ['a paste at another indentation than its copy', '  # @ci:copy x\n  y\n  # @ci:copy-end\n    # @ci:paste x', /another indentation/]
    ])('refuses %s, in every render', (_name, text, message) => {
      expect(() => renderWorkflowTemplate(text)).toThrow(message)
      expect(() => renderWorkflowTemplate(text, COMMITTED)).toThrow(message)
    })
  })

  // #1423: a block that only a runner that commits to something renders, and a line that says one thing for it and another for the other renders
  describe('the runner markers (#1423)', () => {
    const COMMITTED: CiWorkflowPlan = {
      ...RUNNER,
      places: { ...RUNNER.places, prReady: { type: 'runner', label: 'build-box', commitment: { maxDiskGb: 40 } } }
    }
    const block = ['a:', '  # @ci:placed', '  p: 1', '  # @ci:runner', '  r: 2', '  # @ci:end', '  q: 3', '  # @ci:end', '  z: 4'].join('\n')

    it('renders a runner block only when a runner commits to something, inside the placed render', () => {
      expect(renderWorkflowTemplate(block)).toBe('a:\n  z: 4')
      expect(renderWorkflowTemplate(block, LOCAL)).toBe('a:\n  p: 1\n  q: 3\n  z: 4')
      expect(renderWorkflowTemplate(block, RUNNER)).toBe('a:\n  p: 1\n  q: 3\n  z: 4')
      expect(renderWorkflowTemplate(block, COMMITTED)).toBe('a:\n  p: 1\n  r: 2\n  q: 3\n  z: 4')
    })

    it('swaps a line for a runner that commits to something, and keeps the placed line for every other render', () => {
      const text = ['a:', '  b: 1 # @ci:swap b: 2 # @ci:runner b: 3', '  c: 4 # @ci:runner c: 5', '  d: 6'].join('\n')
      expect(renderWorkflowTemplate(text)).toBe('a:\n  b: 1\n  c: 4\n  d: 6')
      expect(renderWorkflowTemplate(text, RUNNER)).toBe('a:\n  b: 2\n  c: 4\n  d: 6')
      expect(renderWorkflowTemplate(text, COMMITTED)).toBe('a:\n  b: 3\n  c: 5\n  d: 6')
    })

    it('allows a runner block inside a placed block and on its own, and refuses one inside a runner block, a placed block inside a runner block, and a third level', () => {
      expect(() => renderWorkflowTemplate('# @ci:runner\nx\n# @ci:end', COMMITTED)).not.toThrow()
      expect(() => renderWorkflowTemplate('# @ci:runner\n# @ci:runner\n# @ci:end\n# @ci:end', COMMITTED)).toThrow(/placed block/)
      expect(() => renderWorkflowTemplate('# @ci:runner\n# @ci:placed\n# @ci:end\n# @ci:end', COMMITTED)).toThrow(/placed block/)
      expect(() => renderWorkflowTemplate('# @ci:placed\n# @ci:runner\n# @ci:runner\n# @ci:end\n# @ci:end\n# @ci:end', COMMITTED)).toThrow(/placed block/)
    })

    it('bakes the commitment and the options of the service container of each kind, only for a plan a runner commits to something in', () => {
      const bare = placedValues(RUNNER)
      expect(Object.keys(bare).filter((key) => /COMMITMENT|SERVICE_OPTIONS/.test(key))).toEqual([])
      const committed = placedValues({
        ...COMMITTED,
        places: {
          ...COMMITTED.places,
          nightly: {
            type: 'runner',
            label: 'night-box',
            commitment: { windows: [{ days: ['sat'], from: '01:00', to: '05:00' }], timezone: 'UTC', maxLoadPerCore: 0.5, maxCores: 4, maxMemoryGb: 8 }
          }
        }
      })
      expect(JSON.parse(committed.CI_COMMITMENT_PR_READY)).toEqual({ label: 'build-box', maxDiskGb: 40 })
      expect(JSON.parse(committed.CI_COMMITMENT_NIGHTLY)).toEqual({ label: 'night-box', windows: [{ days: ['sat'], from: '01:00', to: '05:00' }], timezone: 'UTC', maxLoadPerCore: 0.5 })
      expect(committed.CI_COMMITMENT_RELEASE).toBe('')
      expect(committed.CI_SERVICE_OPTIONS_PR_READY).toBe('')
      expect(committed.CI_SERVICE_OPTIONS_NIGHTLY).toBe('--cpus 2 --memory 4096m')
      expect(committed.CI_SERVICE_OPTIONS_RELEASE).toBe('')
    })

    it('gives no commitment to a machine that only caps its cores: nothing can be checked before a job', () => {
      const caps: CiWorkflowPlan = { ...RUNNER, places: { ...RUNNER.places, prReady: { type: 'runner', label: 'build-box', commitment: { maxCores: 2 } } } }
      expect(placedValues(caps).CI_COMMITMENT_PR_READY).toBe('')
      expect(placedValues(caps).CI_SERVICE_OPTIONS_PR_READY).toBe('--cpus 1')
    })

    it('leaves the render of a plan that has no commitment byte for byte what it was before the runner markers', () => {
      expect(renderWorkflowTemplate(template, RUNNER)).not.toMatch(/commitment|Commitment|gated|service_options/)
      expect(renderWorkflowTemplate(template, LOCAL)).not.toMatch(/commitment|Commitment|gated|service_options/)
      expect(renderWorkflowTemplate(template, MIXED)).not.toMatch(/commitment|Commitment|gated|service_options/)
    })
  })
})

// The place step is the one piece of bash that decides where a run goes: it is run as it is rendered, with what GitHub puts in its environment.
describe('the place step, run on each event', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sf-place-step-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const OWN = { REPOSITORY: 'acme/app', PR_HEAD_REPO: 'acme/app', PR_HEAD_FORK: 'false' }

  async function place(plan: CiWorkflowPlan, env: Record<string, string>): Promise<Record<string, string>> {
    const step = parse(render(plan)).jobs.classify.steps.find((candidate) => candidate.id === 'place')
    const script = path.join(dir, 'place.sh')
    const output = path.join(dir, 'output')
    await writeFile(script, step?.run ?? '')
    await writeFile(output, '')
    const baked = Object.fromEntries(Object.entries(step?.env ?? {}).filter(([, value]) => !value.startsWith('${{')))
    const run = spawnSync('bash', [script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...baked, EVENT_NAME: '', FORCE_REASON: '', DEFERRED: 'false', REPOSITORY: '', PR_HEAD_REPO: '', PR_HEAD_FORK: '', ...env, GITHUB_OUTPUT: output }
    })
    expect(run.status).toBe(0)
    return Object.fromEntries(
      (await readFile(output, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    )
  }

  it('keeps a pull request of the repository on this computer: GitHub waits for its statuses', async () => {
    expect(await place(LOCAL, { EVENT_NAME: 'pull_request', ...OWN })).toEqual({ where: 'local', runs_on: '"ubuntu-latest"', deferred: 'false' })
  })

  it('keeps a draft pull request of the repository deferred, as it was', async () => {
    expect(await place(LOCAL, { EVENT_NAME: 'pull_request', DEFERRED: 'true', ...OWN })).toMatchObject({ where: 'local', deferred: 'true' })
  })

  it.each([
    ['a fork', { PR_HEAD_REPO: 'mallory/app', PR_HEAD_FORK: 'true' }],
    ['a fork of the same name that says it is a fork', { PR_HEAD_REPO: 'acme/app', PR_HEAD_FORK: 'true' }],
    ['a fork whose repository was deleted', { PR_HEAD_REPO: '', PR_HEAD_FORK: '' }],
    ['an origin that does not say whether it is a fork', { PR_HEAD_FORK: '' }],
    ['another repository that says it is no fork', { PR_HEAD_REPO: 'mallory/app', PR_HEAD_FORK: 'false' }]
  ])('runs a pull request from %s on GitHub-hosted runners, never on the placement', async (_name, head) => {
    expect(await place(LOCAL, { EVENT_NAME: 'pull_request', ...OWN, ...head })).toEqual({ where: 'github', runs_on: '"ubuntu-latest"', deferred: 'false' })
  })

  it('runs a pull request of the repository on the runner the placement names', async () => {
    expect(await place(RUNNER, { EVENT_NAME: 'pull_request', ...OWN })).toEqual({ where: 'runner', runs_on: '["self-hosted","build-box"]', deferred: 'false' })
  })

  it('runs a pull request from a fork on GitHub-hosted runners even when the placement names a runner', async () => {
    expect(await place(RUNNER, { EVENT_NAME: 'pull_request', ...OWN, PR_HEAD_REPO: 'mallory/app', PR_HEAD_FORK: 'true' })).toMatchObject({ where: 'github', runs_on: '"ubuntu-latest"' })
  })

  it.each(['merge_group', 'workflow_dispatch', 'repository_dispatch'])('runs %s on GitHub-hosted runners: nothing else can validate a merge commit or a manual run', async (event) => {
    expect(await place(RUNNER, { EVENT_NAME: event, ...OWN })).toEqual({ where: 'github', runs_on: '"ubuntu-latest"', deferred: 'false' })
  })

  it('defers a push to a working branch whose checks run on this computer: there is no status to wait for on a merge commit', async () => {
    expect(await place(LOCAL, { EVENT_NAME: 'push', FORCE_REASON: 'EVENT_FORCED_FULL' })).toEqual({ where: 'local', runs_on: '"ubuntu-latest"', deferred: 'true' })
  })

  it('runs the release builds where the placement puts them', async () => {
    expect(await place(MIXED, { EVENT_NAME: 'push', FORCE_REASON: 'RELEASE_EVENT_FULL' })).toMatchObject({ where: 'github' })
  })

  it('runs the nightly suites where the placement puts them, on their own', async () => {
    expect(await place(MIXED, { EVENT_NAME: 'schedule' })).toEqual({ where: 'runner', runs_on: '["self-hosted","build-box"]', deferred: 'false' })
  })

  it('defers a nightly run placed on this computer', async () => {
    expect(await place(LOCAL, { EVENT_NAME: 'schedule' })).toMatchObject({ where: 'local', deferred: 'true' })
  })
})

// AC-2: a job runs in one place. The verdict is what turns a job that ran in two places, or in none, into a red check: it is run as it is rendered.
describe('the verdict step: a job is in exactly one place', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sf-verdict-step-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const ALL_FALSE = { GUARDS: 'false', DOCS: 'false', FRONTEND: 'false', BACKEND: 'false', SHARED: 'false', HARNESS_SCAFFOLD: 'false', LIFECYCLE: 'false' }
  const GREEN = { CLASSIFY_RESULT: 'success', CONTRACT_VERSION: '1', EXECUTE: 'true', FULL: 'false', MODE: 'selective', REASON_CODE: 'X' }

  function verdict(plan: CiWorkflowPlan | undefined, env: Record<string, string>) {
    const step = parse(render(plan)).jobs.validation_result.steps[0]
    const script = path.join(dir, 'verdict.sh')
    return writeFile(script, step.run ?? '').then(() =>
      spawnSync('bash', [script], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', VALIDATE_RESULT: 'skipped', LIFECYCLE_RESULT: 'skipped', ...GREEN, ...ALL_FALSE, ...env } })
    )
  }

  it('is green when the validation runs on this computer, GitHub ran none of it, and the local statuses are green', async () => {
    expect((await verdict(LOCAL, { WHERE: 'local', LOCAL_STATUSES_RESULT: 'success' })).status).toBe(0)
  })

  it.each(['failure', 'skipped', 'cancelled'])('is red when the local statuses job is %s for a pull request placed on this computer', async (result) => {
    expect((await verdict(LOCAL, { WHERE: 'local', LOCAL_STATUSES_RESULT: result })).status).toBe(1)
  })

  // the lanes of work placed on this computer are forced off, so a validation job that ran anyway is one that runs in two places
  it.each<Record<string, string>>([{ VALIDATE_RESULT: 'success' }, { LIFECYCLE_RESULT: 'success' }])(
    'is red when a validation job ran on GitHub for work placed on this computer: it would run twice (%j)',
    async (ran) => {
      expect((await verdict(LOCAL, { WHERE: 'local', LOCAL_STATUSES_RESULT: 'success', ...ran })).status).toBe(1)
    }
  )

  it('is red when the local statuses job ran for work that is on a runner: it would run in two places', async () => {
    expect((await verdict(RUNNER, { WHERE: 'runner', LOCAL_STATUSES_RESULT: 'success', VALIDATE_RESULT: 'success', SHARED: 'true' })).status).toBe(1)
  })

  it.each(['runner', 'github'])('is green when the validation ran on %s and the local statuses job was skipped', async (where) => {
    expect((await verdict(RUNNER, { WHERE: where, LOCAL_STATUSES_RESULT: 'skipped', VALIDATE_RESULT: 'success', SHARED: 'true' })).status).toBe(0)
  })

  it('is green for a run that was deferred: nothing was asked of anybody', async () => {
    expect((await verdict(LOCAL, { WHERE: 'local', EXECUTE: 'false', LOCAL_STATUSES_RESULT: 'skipped' })).status).toBe(0)
  })

  it.each(['', 'somewhere'])('is red when the place step gave no place, or one it does not know (%j)', async (where) => {
    expect((await verdict(LOCAL, { WHERE: where, LOCAL_STATUSES_RESULT: 'skipped' })).status).toBe(1)
  })

  it('is the verdict it was for a project that chose nothing: green when the validation ran', async () => {
    expect((await verdict(undefined, { VALIDATE_RESULT: 'success', SHARED: 'true' })).status).toBe(0)
  })

  it('is the verdict it was for a project that chose nothing: red when the validation it asked for did not run', async () => {
    expect((await verdict(undefined, { VALIDATE_RESULT: 'skipped', SHARED: 'true' })).status).toBe(1)
  })
})
