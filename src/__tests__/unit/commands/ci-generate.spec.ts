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

const generate = (options: GenerateOptions = {}, readFacts?: () => Promise<RepositoryFacts>, readRequiredChecks?: (branches: readonly string[]) => Promise<string[] | undefined>) =>
  generateCiDefinitions({ root, options }, { out: (text) => output.push(text), readFacts, readRequiredChecks })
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

  describe('what the gate rests on, said in the report and in the JSON', () => {
    it('warns when GitHub waits only for the status the agent posts itself (M2)', async () => {
      await project(LOCAL_CI)
      await generate()
      expect(output.join('\n')).toContain('Warning: GitHub runs no validation of the pull-request-ready check')
      expect(output.join('\n')).toContain('anyone who can write commit statuses on the repository')
    })

    it('carries the same warning in the JSON report', async () => {
      await project(LOCAL_CI)
      await generate({ json: true })
      expect((JSON.parse(output.join('\n')).warnings as string[]).join('\n')).toContain('anyone who can write commit statuses on the repository')
    })

    it('does not say it when the statuses are the ones a Molten pipeline publishes', async () => {
      await project(LOCAL_CI)
      await mkdir(path.join(root, '.molten'), { recursive: true })
      await writeFile(path.join(root, '.molten/project.json'), JSON.stringify({ ci: { statuses: 'github', jobs: [{ name: 'lint' }, { name: 'unit' }] } }))
      await generate()
      expect(output.join('\n')).toContain('GitHub waits for these commit statuses on the pull request: local-lint, local-unit')
      expect(output.join('\n')).not.toContain('anyone who can write commit statuses')
    })

    it('warns about the jobs of the pipeline that the recorded list does not require (L3)', async () => {
      await project(LOCAL_CI, render(), { workflow: { tool: 'none', workingBranch: 'develop', localCi: { requiredStatuses: ['local-lint'] } } })
      await mkdir(path.join(root, '.molten'), { recursive: true })
      await writeFile(path.join(root, '.molten/project.json'), JSON.stringify({ ci: { statuses: 'github', jobs: [{ name: 'lint' }, { name: 'unit' }] } }))

      await generate()

      expect(output.join('\n')).toContain('Warning: .molten/project.json also runs local-unit, which workflow.localCi.requiredStatuses does not require')
      expect(output.join('\n')).toContain('sf workflow set-local-ci --from-molten')
    })
  })

  // #1423: a runner that commits to a window, a load or a disk gets the commitment job, and the branches are asked what they require
  describe('a runner that commits to something', () => {
    const COMMITTED_CI = {
      resources: {
        github: {},
        local: {},
        machines: [
          {
            label: 'build-box',
            platform: 'linux',
            arch: 'x64',
            trusted: true,
            via: 'runner',
            commitment: { windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }], timezone: 'Europe/Paris', maxLoadPerCore: 0.7 }
          }
        ]
      },
      policy: RUNNER_CI.policy,
      placement: RUNNER_CI.placement
    }
    const PRIVATE = async (): Promise<RepositoryFacts> => ({ source: 'github', visibility: 'private' })

    it('writes the workflow with the commitment job, and asks for the checks of the working branch and of the main branch, once', async () => {
      await project(COMMITTED_CI)
      const required = jest.fn(async () => ['CI / Required gate'])

      await generate({}, PRIVATE, required)

      expect(await read(WORKFLOW)).toContain('name: CI / Commitment gate')
      expect(required).toHaveBeenCalledTimes(1)
      expect(required).toHaveBeenCalledWith(['develop', 'master'])
      expect(output.join('\n')).not.toContain('required check of a branch')
    })

    it.each(['CI / Impact validation', 'CI / Lifecycle validation', 'CI / Commitment'])(
      'warns, in the report and in the JSON, that %s is a required check, and says which one to require',
      async (name) => {
        await project(COMMITTED_CI)
        const required = async () => ['CI / Required gate', name]

        await generate({}, PRIVATE, required)
        expect(output.join('\n')).toContain(`Warning: ${name} is a required check of a branch the pull requests go to`)
        expect(output.join('\n')).toContain('Require CI / Required gate only')

        output.length = 0
        await generate({ json: true }, PRIVATE, required)
        const report = JSON.parse(output.join('\n')) as { warnings: string[] }
        expect(report.warnings.join('\n')).toContain(`${name} is a required check of a branch the pull requests go to`)
      }
    )

    it('warns when the required checks could not be read, and writes the workflow all the same', async () => {
      await project(COMMITTED_CI)
      await generate({}, PRIVATE, async () => undefined)
      expect(output.join('\n')).toContain('Warning: The required checks of the branches the pull requests go to could not be read from GitHub')
      expect(await read(WORKFLOW)).toContain('name: CI / Commitment gate')
    })

    it('warns on --dry-run too, and writes nothing', async () => {
      await project(COMMITTED_CI)
      await generate({ dryRun: true }, PRIVATE, async () => ['CI / Impact validation'])
      expect(output.join('\n')).toContain('Warning: CI / Impact validation is a required check of a branch the pull requests go to')
      expect(await read(WORKFLOW)).toBe(render())
    })

    it('moves nothing it warns about: the schedule of the nightly suites stays what the template says, and the heavy jobs keep their names', async () => {
      await project(COMMITTED_CI)
      await generate({}, PRIVATE, async () => ['CI / Impact validation'])
      const written = await read(WORKFLOW)
      expect(written).toContain("cron: '0 3 * * 1'")
      expect(written).toContain('name: CI / Impact validation')
      expect(written).toContain('name: CI / Lifecycle validation')
    })

    it('does not ask GitHub for the required checks when no runner commits to something, or when nothing is placed on a runner', async () => {
      const required = jest.fn(async () => ['CI / Impact validation'])
      await project(RUNNER_CI)
      await generate({}, PRIVATE, required)
      await project(DEFAULT_CI)
      await generate({}, PRIVATE, required)
      await project(LOCAL_CI)
      await generate({}, PRIVATE, required)
      expect(required).not.toHaveBeenCalled()
    })

    it('asks for nothing, and warns of nothing, when no reader is given', async () => {
      await project(COMMITTED_CI)
      await generate({}, PRIVATE)
      expect(output.join('\n')).not.toContain('required check')
    })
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

    // #1420: `runs-on: [self-hosted, linux]` goes to any Linux self-hosted runner, so a machine under a label GitHub gives to runners is never written into a workflow
    describe.each(['linux', 'Linux', 'self-hosted', 'x64', 'arm64', 'ubuntu-latest', 'macos-15', 'macos-latest', 'xcode-27'])('a machine recorded as a runner under %s', (label) => {
      const under = {
        resources: { github: {}, local: {}, machines: [{ label, platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] },
        policy: { mode: 'fixed', resource: label },
        placement: { agentTests: label, prReady: label, nightly: label, release: label }
      }

      it('is refused (exit 2) for a private repository too, with the label named and the executor offered, and the workflow is left as it is', async () => {
        await project(under)

        const error = await refused(generate({}, async () => ({ source: 'github', visibility: 'private' })))

        expect(error.exitCode).toBe(2)
        expect(output.join('\n')).toContain(`the label ${label} is `)
        expect(output.join('\n')).toContain('via: executor')
        expect(await read(WORKFLOW)).toBe(render())
        expect(await read(WORKFLOW)).not.toContain('self-hosted')
        expect(existsSync(path.join(root, `${WORKFLOW}.saasfoundry.new`))).toBe(false)
      })
    })

    // an ordinary name of a machine that starts like a name of GitHub (macos-mini, ubuntu-box, windows-laptop) is a label of the project's own
    it.each(['linux-box', 'macos-mini', 'ubuntu-box', 'windows-laptop'])('writes the workflow for a runner whose label merely starts like a name of GitHub: %s', async (label) => {
      await project({
        ...RUNNER_CI,
        resources: { github: {}, local: {}, machines: [{ label, platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] },
        policy: { mode: 'fixed', resource: label },
        placement: { agentTests: label, prReady: label, nightly: label, release: label }
      })
      await generate({}, async () => ({ source: 'github', visibility: 'private' }))
      expect(await read(WORKFLOW)).toContain(`'["self-hosted","${label}"]'`)
    })

    // fail closed, as the constraints do: a visibility nobody could read is treated as public
    it.each([
      ['GitHub did not say', async () => ({ source: 'unknown' }) as RepositoryFacts],
      ['nothing was read', undefined]
    ])('refuses a self-hosted runner when the visibility of the repository was not read (%s), and exits 2', async (_name, readFacts) => {
      await project(RUNNER_CI)

      const error = await refused(generate({}, readFacts))

      expect(error.exitCode).toBe(2)
      expect(output.join('\n')).toContain('build-box is a self-hosted runner and the visibility of the repository could not be read, so it is treated as public')
      expect(await read(WORKFLOW)).toBe(render())
      expect(existsSync(path.join(root, `${WORKFLOW}.saasfoundry.new`))).toBe(false)
    })

    describe('says whether the workflow that is there still targets a lent machine, since a refusal changes nothing (L5)', () => {
      const RUNNER_PLAN: CiWorkflowPlan = {
        places: { prReady: { type: 'runner', label: 'build-box' }, nightly: { type: 'runner', label: 'build-box' }, release: { type: 'runner', label: 'build-box' } },
        localStatuses: []
      }
      const PUBLIC = async (): Promise<RepositoryFacts> => ({ source: 'github', visibility: 'public' })

      it('says it still does, when the workflow was generated onto the machine and the repository turned out public', async () => {
        await project(RUNNER_CI, render(RUNNER_PLAN))
        await refused(generate({}, PUBLIC))
        expect(output.join('\n')).toContain(`${WORKFLOW} still sends work to a lent machine (a self-hosted runner): nothing was changed, so it keeps doing so until the placement is fixed`)
      })

      it('says it does not, when the workflow is the default one', async () => {
        await project(RUNNER_CI)
        await refused(generate({}, PUBLIC))
        expect(output.join('\n')).toContain(`${WORKFLOW} sends no work to a lent machine.`)
        expect(output.join('\n')).not.toContain('still sends work to a lent machine')
      })

      it('says it in JSON too, one entry per workflow file', async () => {
        await project(RUNNER_CI, render(RUNNER_PLAN))
        await refused(generate({ json: true }, PUBLIC))
        expect(JSON.parse(output.join('\n')).workflows).toEqual([{ path: WORKFLOW, lentMachine: true }])
      })

      it('recognises the label of a declared machine as well as self-hosted, and ignores a comment', async () => {
        await project(RUNNER_CI, `${render()}\n# build-box and self-hosted are named in this comment only\n`)
        await refused(generate({ json: true }, PUBLIC))
        expect(JSON.parse(output.join('\n')).workflows).toEqual([{ path: WORKFLOW, lentMachine: false }])
        output.length = 0
        await project(RUNNER_CI, render().replace('runs-on: ubuntu-latest', 'runs-on: build-box'))
        await refused(generate({ json: true }, PUBLIC))
        expect(JSON.parse(output.join('\n')).workflows).toEqual([{ path: WORKFLOW, lentMachine: true }])
      })

      it('says nothing of it for a project that has no workflow file', async () => {
        await project(RUNNER_CI)
        await rm(path.join(root, WORKFLOW))
        await refused(generate({}, PUBLIC))
        expect(output.join('\n')).not.toContain('lent machine.')
        expect(output.join('\n')).not.toContain('still sends work')
      })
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
    expect(await definitionsStatus({ root })).toEqual({ state: 'current', lines: [], placed: true })
  })

  it('says whether the placement puts work off GitHub-hosted runners, so that a caller can keep quiet about a default workflow', async () => {
    await project(DEFAULT_CI, `${render()}# older template\n`, { fileHashes: { [WORKFLOW]: hashFileContent(`${render()}# older template\n`) } })
    const status = await definitionsStatus({ root })
    expect(status.placed).toBe(false)
  })

  it('asks GitHub nothing for a project that chose nothing, and asks for a runner', async () => {
    const readFacts = jest.fn(async (): Promise<RepositoryFacts> => ({ source: 'github', visibility: 'private' }))
    await project(DEFAULT_CI)
    await definitionsStatus({ root }, { readFacts })
    expect(readFacts).not.toHaveBeenCalled()

    await project(RUNNER_CI)
    const status = await definitionsStatus({ root }, { readFacts })
    expect(readFacts).toHaveBeenCalledTimes(1)
    expect(status.state).toBe('outdated')
  })

  it('says a runner cannot be generated while the visibility is not read', async () => {
    await project(RUNNER_CI)
    const status = await definitionsStatus({ root }, { readFacts: async () => ({ source: 'unknown' }) })
    expect(status.state).toBe('refused')
    expect(status.lines[0]).toContain('the visibility of the repository could not be read, so it is treated as public')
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
