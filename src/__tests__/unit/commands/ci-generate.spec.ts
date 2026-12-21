import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import { definitionsStatus, generateCiDefinitions, type GenerateOptions } from '../../../ci/generate'
import { CiPlacementError } from '../../../ci/placement-record'
import { setCiPolicy, type PolicySetDeps } from '../../../ci/policy-set'
import type { RepositoryFacts } from '../../../ci/repo-context'
import type { CiWorkflowPlan } from '../../../ci/workflow-plan'
import { hashFileContent } from '../../../utils'

// #1419 (FR-CIP-005) — `sf ci generate`, and what `sf ci policy set` says about the definitions once it has written the policy. The output and the
// reading of the repository are injected; the files are real.

const WORKFLOW = '.github/workflows/test.yml'
const LOCAL_CI = { resources: { github: {}, local: {} }, policy: { mode: 'fixed', resource: 'local' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'local', release: 'local' } }
const DEFAULT_CI = { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } }
const LOCAL_PLAN: CiWorkflowPlan = {
  places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'elsewhere', resource: 'local' }, release: { type: 'elsewhere', resource: 'local' } },
  localStatuses: ['AI testing / Local CI']
}
const RUNNER_CI = {
  resources: { github: {}, local: {}, machines: [{ label: 'build-box', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] },
  policy: { mode: 'fixed', resource: 'build-box' },
  placement: { agentTests: 'build-box', prReady: 'build-box', nightly: 'build-box', release: 'build-box' }
}

let root: string
let output: string[]
let template: string
beforeAll(async () => {
  template = await readValidationWorkflowTemplate()
})
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sf-ci-generate-'))
  output = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const render = (plan?: CiWorkflowPlan) => renderValidationWorkflow(template, { profile: 'monorepo', mainBranch: 'master', workingBranch: 'develop', workflow: { workingBranch: 'develop' }, plan })
const read = (file: string) => readFile(path.join(root, file), 'utf8')

async function project(ci: unknown, workflow: string | undefined = render(), extra: Record<string, unknown> = {}): Promise<void> {
  const manifest = {
    version: '1.6.0',
    manifestVersion: 5,
    generatedAt: '2026-01-01T00:00:00.000Z',
    structure: 'monorepo',
    projectName: 'shop',
    mainBranch: 'master',
    workflow: { tool: 'none', workingBranch: 'develop' },
    ci,
    fileHashes: workflow === undefined ? {} : { [WORKFLOW]: hashFileContent(render()) },
    ...extra
  }
  await writeFile(path.join(root, '.saasfoundry.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  if (workflow !== undefined) {
    await mkdir(path.join(root, '.github/workflows'), { recursive: true })
    await writeFile(path.join(root, WORKFLOW), workflow)
  }
}

const generate = (options: GenerateOptions = {}, readFacts?: () => Promise<RepositoryFacts>) => generateCiDefinitions({ root, options }, { out: (text) => output.push(text), readFacts })
const refused = async (promise: Promise<unknown>): Promise<CiPlacementError> => {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(CiPlacementError)
  return error as CiPlacementError
}

describe('sf ci generate', () => {
  it('writes the workflow the placement gives, and says where each kind of work runs and what GitHub waits for', async () => {
    await project(LOCAL_CI)

    await generate()

    expect(await read(WORKFLOW)).toBe(render(LOCAL_PLAN))
    const lines = output.join('\n').split('\n')
    expect(lines.slice(0, 7)).toEqual([
      'CI definitions, from the placement (what the GitHub workflow runs):',
      '  pull-request-ready check  this computer (not in the workflow)',
      '  nightly full suites       this computer (not in the workflow)',
      '  release builds            this computer (not in the workflow)',
      'GitHub waits for these commit statuses on the pull request: AI testing / Local CI',
      '',
      `${WORKFLOW}: written`
    ])
    expect(lines.slice(7).join('\n')).toContain('Warning: GitHub no longer validates')
  })

  it('says it is already as the placement renders it, and writes nothing, when it is', async () => {
    await project(LOCAL_CI, render(LOCAL_PLAN))
    await generate()
    expect(output.join('\n')).toContain(`${WORKFLOW}: already as the placement renders it`)
  })

  it('leaves the workflow of a project that chose nothing as it is: GitHub keeps validating', async () => {
    await project(DEFAULT_CI)
    await generate()
    expect(await read(WORKFLOW)).toBe(render())
    expect(output.join('\n')).toContain(`${WORKFLOW}: already as the placement renders it`)
  })

  it('shows what it would do on --dry-run and writes nothing', async () => {
    await project(LOCAL_CI)
    await generate({ dryRun: true })
    expect(await read(WORKFLOW)).toBe(render())
    expect(output.join('\n')).toContain(`${WORKFLOW}: would be written`)
  })

  it('reports a workflow edited by hand, leaves it, and points at the sidecar', async () => {
    await project(LOCAL_CI, `${render()}# ours\n`)

    await generate()

    expect(await read(WORKFLOW)).toBe(`${render()}# ours\n`)
    expect(await read(`${WORKFLOW}.saasfoundry.new`)).toBe(render(LOCAL_PLAN))
    expect(output.join('\n')).toContain(`${WORKFLOW}: edited by hand: not overwritten`)
    expect(output.join('\n')).toContain(`The version the placement renders is in ${WORKFLOW}.saasfoundry.new`)
  })

  it('says a project with no stack has no workflow to generate', async () => {
    await project(LOCAL_CI, undefined, { structure: 'cli' })
    await generate()
    expect(output.join('\n')).toContain('This project has no generated GitHub workflow (no technical stack), so there is nothing to generate.')
  })

  it('outputs a versioned report with --json', async () => {
    await project(LOCAL_CI)

    await generate({ json: true })

    const report = JSON.parse(output.join('\n'))
    expect(report).toMatchObject({
      definitionsVersion: 1,
      written: true,
      dryRun: false,
      places: { prReady: 'this computer (not in the workflow)', nightly: 'this computer (not in the workflow)', release: 'this computer (not in the workflow)' },
      localStatuses: ['AI testing / Local CI'],
      files: [{ path: WORKFLOW, state: 'written' }]
    })
    expect(report.warnings.length).toBeGreaterThan(0)
  })

  describe('it refuses, writes nothing, and exits 2 while the placement does not hold', () => {
    it('shows each thing that stops it, with how to fix it', async () => {
      await project({ ...LOCAL_CI, policy: { mode: 'fixed', resource: 'github' } })

      const error = await refused(generate())

      expect(error.exitCode).toBe(2)
      expect(error.message).toBe('not generated: the placement does not hold, so no definition was written.')
      expect(output.join('\n')).toContain('The CI definitions cannot be generated from the placement as it stands:')
      expect(output.join('\n')).toContain('ci.placement.agentTests')
      expect(await read(WORKFLOW)).toBe(render())
      expect(existsSync(path.join(root, `${WORKFLOW}.saasfoundry.new`))).toBe(false)
    })

    it('says so in JSON too', async () => {
      await project({ ...LOCAL_CI, policy: { mode: 'fixed', resource: 'github' } })
      await refused(generate({ json: true }))
      expect(JSON.parse(output.join('\n'))).toMatchObject({
        definitionsVersion: 1,
        written: false,
        refused: true,
        refusals: expect.arrayContaining([expect.objectContaining({ path: 'ci.placement.agentTests' })])
      })
    })

    it('refuses a self-hosted runner of a repository GitHub says is public', async () => {
      await project(RUNNER_CI)

      const error = await refused(generate({}, async () => ({ source: 'github', visibility: 'public' })))

      expect(error.exitCode).toBe(2)
      expect(output.join('\n')).toContain('build-box is a self-hosted runner and the repository is public')
      expect(await read(WORKFLOW)).toBe(render())
    })

    it('writes the runner of a private repository', async () => {
      await project(RUNNER_CI)
      await generate({}, async () => ({ source: 'github', visibility: 'private' }))
      expect(await read(WORKFLOW)).toContain('fromJSON(needs.classify.outputs.runs_on)')
      expect(await read(WORKFLOW)).toContain(`'["self-hosted","build-box"]'`)
    })

    it('does not read the manifest of a checkout that has none', async () => {
      const error = await refused(generate())
      expect(error.exitCode).toBe(1)
    })
  })
})

describe('what sf ci policy set says about the definitions', () => {
  it('says whether the workflow still matches the placement the manifest records, and writes nothing', async () => {
    await project(LOCAL_CI)
    const before = await read(WORKFLOW)

    const status = await definitionsStatus({ root })

    expect(status.state).toBe('outdated')
    expect(status.lines).toEqual(['The CI definitions follow the placement: run sf ci generate to update the GitHub workflow (sf ci generate --dry-run shows what changes first).'])
    expect(await read(WORKFLOW)).toBe(before)
  })

  it('says nothing when the workflow is what the placement renders', async () => {
    await project(LOCAL_CI, render(LOCAL_PLAN))
    expect(await definitionsStatus({ root })).toEqual({ state: 'current', lines: [] })
  })

  it('says nothing for a project with no workflow', async () => {
    await project(LOCAL_CI, undefined, { structure: 'cli' })
    expect(await definitionsStatus({ root })).toEqual({ state: 'none', lines: [] })
  })

  it('says the placement cannot be turned into a workflow yet, with the first thing that stops it', async () => {
    await project({ ...LOCAL_CI, policy: { mode: 'fixed', resource: 'github' } })
    const status = await definitionsStatus({ root })
    expect(status.state).toBe('refused')
    expect(status.lines[0]).toContain('The CI definitions cannot follow this placement yet:')
    expect(status.lines[0]).toContain('Run sf ci generate to see everything that stops them.')
  })

  describe('after the policy is written (#1419: tell the developer, or regenerate)', () => {
    const deps = (extra: Partial<PolicySetDeps> = {}): PolicySetDeps => ({ interactive: false, confirm: async () => true, out: (text) => output.push(text), err: () => undefined, ...extra })
    const set = (dependencies: PolicySetDeps) => setCiPolicy({ root, mode: 'fixed', resource: 'local', options: { yes: true } }, dependencies)

    it('prints what the definitions need after "Recorded", and writes only the manifest', async () => {
      await project(DEFAULT_CI)
      const before = await read(WORKFLOW)

      await set(deps({ definitions: () => definitionsStatus({ root }) }))

      expect(output.at(-2)).toBe('Recorded in .saasfoundry.json.')
      expect(output.at(-1)).toBe('The CI definitions follow the placement: run sf ci generate to update the GitHub workflow (sf ci generate --dry-run shows what changes first).')
      expect(await read(WORKFLOW)).toBe(before)
    })

    it('says it in the versioned JSON too', async () => {
      await project(DEFAULT_CI)
      await setCiPolicy({ root, mode: 'fixed', resource: 'local', options: { yes: true, json: true } }, deps({ definitions: () => definitionsStatus({ root }) }))
      expect(JSON.parse(output.join('\n'))).toMatchObject({ written: true, definitions: 'outdated' })
    })

    it('says nothing more when nothing asked about the definitions', async () => {
      await project(DEFAULT_CI)
      await set(deps())
      expect(output.at(-1)).toBe('Recorded in .saasfoundry.json.')
    })
  })
})
