import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import {
  applyDefinitions,
  existingWorkflowReach,
  needsGeneration,
  outcomeLines,
  planDefinitions,
  planDefinitionsAsked,
  reachLines,
  renderPlacedWorkflows,
  workflowTargets
} from '../../../ci/definitions'
import type { RepositoryFacts } from '../../../ci/repo-context'
import type { CiWorkflowPlan } from '../../../ci/workflow-plan'
import { hashFileContent } from '../../../utils'

// #1419 (FR-CIP-005, AC-3) — the CI definitions written into a project: a workflow nobody edited is replaced, one that was edited by hand is never
// overwritten (the change lands in a sidecar and is reported), and `sf update` renders what `sf ci generate` wrote.

const WORKFLOW = '.github/workflows/test.yml'
const LOCAL_CI = {
  resources: { github: {}, local: {} },
  policy: { mode: 'fixed', resource: 'local' },
  placement: { agentTests: 'local', prReady: 'local', nightly: 'local', release: 'local' }
}
const GITHUB_CI = { ...LOCAL_CI, policy: { mode: 'fixed', resource: 'github' }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } }
const LOCAL_PLAN: CiWorkflowPlan = {
  places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'elsewhere', resource: 'local' }, release: { type: 'elsewhere', resource: 'local' } },
  localStatuses: ['AI testing / Local CI']
}

let root: string
let template: string
beforeAll(async () => {
  template = await readValidationWorkflowTemplate()
})
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sf-definitions-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const render = (plan?: CiWorkflowPlan, profile: 'monorepo' | 'api' | 'web' = 'monorepo') =>
  renderValidationWorkflow(template, { profile, mainBranch: 'master', workingBranch: 'develop', workflow: { workingBranch: 'develop' }, plan })

function manifestOf(ci: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: '1.6.0',
    manifestVersion: 5,
    generatedAt: '2026-01-01T00:00:00.000Z',
    structure: 'monorepo',
    projectName: 'shop',
    mainBranch: 'master',
    workflow: { tool: 'none', workingBranch: 'develop' },
    ci,
    ...extra
  }
}

/** A project on disk: its manifest (with the hash of each file it tracks) and its files. */
async function project(ci: unknown, files: Record<string, string>, tracked: string[] = Object.keys(files), extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const manifest = manifestOf(ci, { fileHashes: Object.fromEntries(tracked.map((file) => [file, hashFileContent(files[file])])), ...extra })
  await writeFile(path.join(root, '.saasfoundry.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await writeFile(path.join(root, file), content)
  }
  return manifest
}

const read = (file: string) => readFile(path.join(root, file), 'utf8')
const hashes = async () => (JSON.parse(await read('.saasfoundry.json')) as { fileHashes: Record<string, string> }).fileHashes

describe('the workflows a project has', () => {
  it('is the root workflow of a monorepo', () => {
    expect(workflowTargets(manifestOf(undefined))).toEqual([{ path: WORKFLOW, profile: 'monorepo' }])
  })

  it('is the workflow of each repository of a multirepo', () => {
    expect(workflowTargets(manifestOf(undefined, { structure: 'multirepo' }))).toEqual([
      { path: `apps/shop-api/${WORKFLOW}`, profile: 'api' },
      { path: `apps/shop-web/${WORKFLOW}`, profile: 'web' }
    ])
  })

  it.each([
    ['a project with no stack', { structure: 'cli' }],
    ['no project name', { projectName: undefined }],
    ['no manifest', undefined]
  ])('is none for %s', (_name, extra) => {
    expect(workflowTargets(extra === undefined ? undefined : manifestOf(undefined, extra))).toEqual([])
  })
})

describe('writing the definitions', () => {
  it('replaces a workflow nobody edited, and records the hash of what it wrote as the baseline of sf update', async () => {
    const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() })

    const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })

    expect(outcomes).toEqual([{ path: WORKFLOW, state: 'written' }])
    expect(await read(WORKFLOW)).toBe(render(LOCAL_PLAN))
    expect((await hashes())[WORKFLOW]).toBe(hashFileContent(render(LOCAL_PLAN)))
    expect(existsSync(path.join(root, `${WORKFLOW}.saasfoundry.new`))).toBe(false)
  })

  it('leaves every other key of the manifest as it was', async () => {
    const manifest = await project(LOCAL_CI, { [WORKFLOW]: render(), 'README.md': '# shop\n' })
    await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })
    const after = JSON.parse(await read('.saasfoundry.json')) as Record<string, unknown>
    expect({ ...after, fileHashes: undefined }).toEqual({ ...manifest, fileHashes: undefined })
    expect((await hashes())['README.md']).toBe(hashFileContent('# shop\n'))
  })

  it('goes back to the workflow of a project that chose nothing when the placement goes back to GitHub', async () => {
    const manifest = await project(GITHUB_CI, { [WORKFLOW]: render(LOCAL_PLAN) })
    const planning = planDefinitions(manifest, root, {})
    if (!planning.ok) throw new Error('refused')

    await applyDefinitions({ root, manifest, plan: planning.plan })

    expect(await read(WORKFLOW)).toBe(render())
  })

  it('touches nothing when the workflow is what the plan renders', async () => {
    const manifest = await project(LOCAL_CI, { [WORKFLOW]: render(LOCAL_PLAN) })
    const before = await read('.saasfoundry.json')

    const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })

    expect(outcomes).toEqual([{ path: WORKFLOW, state: 'unchanged' }])
    expect(await read('.saasfoundry.json')).toBe(before)
  })

  it('writes nothing on a dry run, and says what it would do', async () => {
    const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() })
    const before = await read('.saasfoundry.json')

    const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN, dryRun: true })

    expect(outcomes).toEqual([{ path: WORKFLOW, state: 'would-write' }])
    expect(needsGeneration(outcomes)).toBe(true)
    expect(await read(WORKFLOW)).toBe(render())
    expect(await read('.saasfoundry.json')).toBe(before)
  })

  describe('AC-3: a workflow edited by hand is not overwritten', () => {
    it('writes the new version to a sidecar, leaves the workflow and its recorded hash as they were, and reports it', async () => {
      const edited = `${render()}\n# our own job\n`
      const manifest = await project(LOCAL_CI, { [WORKFLOW]: edited }, [WORKFLOW])
      await writeFile(path.join(root, '.saasfoundry.json'), `${JSON.stringify({ ...manifest, fileHashes: { [WORKFLOW]: hashFileContent(render()) } }, null, 2)}\n`)

      const outcomes = await applyDefinitions({ root, manifest: JSON.parse(await read('.saasfoundry.json')), plan: LOCAL_PLAN })

      expect(outcomes).toEqual([{ path: WORKFLOW, state: 'sidecar', sidecar: `${WORKFLOW}.saasfoundry.new` }])
      expect(await read(WORKFLOW)).toBe(edited)
      expect(await read(`${WORKFLOW}.saasfoundry.new`)).toBe(render(LOCAL_PLAN))
      expect((await hashes())[WORKFLOW]).toBe(hashFileContent(render()))
      const lines = outcomeLines(outcomes).join('\n')
      expect(lines).toContain(`${WORKFLOW}: edited by hand: not overwritten`)
      expect(lines).toContain(`${WORKFLOW}.saasfoundry.new`)
    })

    it('treats a workflow the manifest never tracked as edited: nobody can say it is the harness to replace', async () => {
      const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() }, [])

      const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })

      expect(outcomes[0].state).toBe('sidecar')
      expect(await read(WORKFLOW)).toBe(render())
      expect(await read(`${WORKFLOW}.saasfoundry.new`)).toBe(render(LOCAL_PLAN))
    })

    it('says on a dry run that it would not overwrite', async () => {
      const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() }, [])
      const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN, dryRun: true })
      expect(outcomes).toEqual([{ path: WORKFLOW, state: 'would-sidecar', sidecar: `${WORKFLOW}.saasfoundry.new` }])
      expect(existsSync(path.join(root, `${WORKFLOW}.saasfoundry.new`))).toBe(false)
    })
  })

  it('leaves a workflow that is not there alone: sf update restores it', async () => {
    const manifest = await project(LOCAL_CI, { 'README.md': '# shop\n' })
    const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })
    expect(outcomes).toEqual([expect.objectContaining({ path: WORKFLOW, state: 'missing' })])
    expect(existsSync(path.join(root, WORKFLOW))).toBe(false)
  })

  it('refuses a workflow that is a link to a file outside the project, and writes nothing through it', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'sf-definitions-outside-'))
    try {
      await writeFile(path.join(outside, 'test.yml'), render())
      const manifest = await project(LOCAL_CI, {})
      await mkdir(path.join(root, '.github/workflows'), { recursive: true })
      await symlink(path.join(outside, 'test.yml'), path.join(root, WORKFLOW))

      const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })

      expect(outcomes).toEqual([expect.objectContaining({ path: WORKFLOW, state: 'refused' })])
      expect(await readFile(path.join(outside, 'test.yml'), 'utf8')).toBe(render())
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  describe('the sidecar is never written through a link (L7)', () => {
    async function linkedSidecar(outside: string): Promise<string> {
      const target = path.join(outside, 'victim.txt')
      await writeFile(target, 'not the workflow\n')
      await symlink(target, path.join(root, `${WORKFLOW}.saasfoundry.new`))
      return target
    }

    it('refuses a workflow that was edited when its sidecar is a link, and writes nothing through it', async () => {
      const outside = await mkdtemp(path.join(tmpdir(), 'sf-definitions-outside-'))
      try {
        const edited = `${render()}# ours\n`
        const manifest = await project(LOCAL_CI, { [WORKFLOW]: edited }, [])
        const victim = await linkedSidecar(outside)

        const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })

        expect(outcomes).toEqual([expect.objectContaining({ path: WORKFLOW, state: 'refused', note: expect.stringContaining('is a link') })])
        expect(await readFile(victim, 'utf8')).toBe('not the workflow\n')
        expect(await read(WORKFLOW)).toBe(edited)
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    })

    it('says so on a dry run too, rather than promising a sidecar it could not write', async () => {
      const outside = await mkdtemp(path.join(tmpdir(), 'sf-definitions-outside-'))
      try {
        const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() }, [])
        await linkedSidecar(outside)
        const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN, dryRun: true })
        expect(outcomes).toEqual([expect.objectContaining({ state: 'refused' })])
        expect(needsGeneration(outcomes)).toBe(false)
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    })

    it('refuses a link that points nowhere as well', async () => {
      const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() }, [])
      await symlink(path.join(root, 'nowhere'), path.join(root, `${WORKFLOW}.saasfoundry.new`))
      const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })
      expect(outcomes[0].state).toBe('refused')
    })

    it('does not look at the sidecar of a workflow nobody edited, which is replaced in place', async () => {
      const outside = await mkdtemp(path.join(tmpdir(), 'sf-definitions-outside-'))
      try {
        const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() })
        const victim = await linkedSidecar(outside)
        const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })
        expect(outcomes).toEqual([{ path: WORKFLOW, state: 'written' }])
        expect(await readFile(victim, 'utf8')).toBe('not the workflow\n')
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    })

    it('still writes a plain sidecar next to an edited workflow, and replaces one a previous run left', async () => {
      const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() }, [])
      await writeFile(path.join(root, `${WORKFLOW}.saasfoundry.new`), 'stale\n')
      const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })
      expect(outcomes[0].state).toBe('sidecar')
      expect(await read(`${WORKFLOW}.saasfoundry.new`)).toBe(render(LOCAL_PLAN))
    })
  })

  it('writes the workflow of each repository of a multirepo, each for its own profile', async () => {
    const files = { [`apps/shop-api/${WORKFLOW}`]: render(undefined, 'api'), [`apps/shop-web/${WORKFLOW}`]: render(undefined, 'web') }
    const manifest = await project(LOCAL_CI, files, Object.keys(files), { structure: 'multirepo' })

    const outcomes = await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })

    expect(outcomes.map((outcome) => outcome.state)).toEqual(['written', 'written'])
    expect(await read(`apps/shop-api/${WORKFLOW}`)).toBe(render(LOCAL_PLAN, 'api'))
    expect(await read(`apps/shop-web/${WORKFLOW}`)).toBe(render(LOCAL_PLAN, 'web'))
  })
})

describe('what sf update renders', () => {
  it('is what sf ci generate wrote, so that a project that chose a place is not offered the default workflow back', async () => {
    const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() })
    await applyDefinitions({ root, manifest, plan: LOCAL_PLAN })

    const regenerated = await mkdtemp(path.join(tmpdir(), 'sf-definitions-regenerated-'))
    try {
      await mkdir(path.join(regenerated, '.github/workflows'), { recursive: true })
      await writeFile(path.join(regenerated, WORKFLOW), render())
      await renderPlacedWorkflows({ projectRoot: regenerated, manifest: JSON.parse(await read('.saasfoundry.json')), liveRoot: root })
      expect(await readFile(path.join(regenerated, WORKFLOW), 'utf8')).toBe(await read(WORKFLOW))
    } finally {
      await rm(regenerated, { recursive: true, force: true })
    }
  })

  it.each([
    ['chose nothing', undefined],
    ['chose GitHub', GITHUB_CI]
  ])('leaves the workflow the builders wrote when the project %s', async (_name, ci) => {
    const manifest = await project(ci, { [WORKFLOW]: render() })
    await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root })
    expect(await read(WORKFLOW)).toBe(render())
  })

  it('leaves the workflow the builders wrote, never a lent machine, when the placement cannot be turned into a workflow', async () => {
    const stale = { ...GITHUB_CI, placement: { ...GITHUB_CI.placement, prReady: 'local' } }
    const manifest = await project(stale, { [WORKFLOW]: render() })
    const report = await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root })
    expect(await read(WORKFLOW)).toBe(render())
    expect(report.rendered).toBe(false)
    expect(report.lines.join('\n')).toContain('the CI placement is not rendered into')
    expect(report.lines.join('\n')).toContain('is offered instead')
  })

  describe('a self-hosted runner (L4: sf update never renders a plan sf ci generate would refuse)', () => {
    const RUNNER_CI = {
      resources: { github: {}, local: {}, machines: [{ label: 'build-box', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] },
      policy: { mode: 'fixed' },
      placement: { agentTests: 'local', prReady: 'build-box', nightly: 'github', release: 'github' }
    }
    const facts = (visibility?: 'public' | 'private' | 'internal'): (() => Promise<RepositoryFacts>) =>
      jest.fn(async () => ({ source: visibility === undefined ? 'unknown' : 'github', ...(visibility === undefined ? {} : { visibility }) }) as RepositoryFacts)

    it.each(['private', 'internal'] as const)('renders the runner of a %s repository, and gives the warnings of the plan to read before the update is applied', async (visibility) => {
      const manifest = await project(RUNNER_CI, { [WORKFLOW]: render() })

      const report = await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root, readFacts: facts(visibility) })

      expect(report.rendered).toBe(true)
      expect(await read(WORKFLOW)).toContain(`'["self-hosted","build-box"]'`)
      expect(report.paths).toEqual([WORKFLOW])
      expect(report.lines.join('\n')).toContain('Warning: build-box needs Docker')
    })

    it('falls back to the workflow the builders wrote on a public repository, and says why', async () => {
      const manifest = await project(RUNNER_CI, { [WORKFLOW]: render() })

      const report = await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root, readFacts: facts('public') })

      expect(report.rendered).toBe(false)
      expect(await read(WORKFLOW)).toBe(render())
      expect(report.lines).toHaveLength(1)
      expect(report.lines[0]).toContain('build-box is a self-hosted runner and the repository is public')
      expect(report.lines[0]).toContain('GitHub-hosted runners')
      expect(report.lines[0]).toContain('sf ci generate')
    })

    it('falls back to it when the visibility could not be read: treated as public, as sf ci generate treats it', async () => {
      const manifest = await project(RUNNER_CI, { [WORKFLOW]: render() })

      const report = await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root, readFacts: facts(undefined) })

      expect(report.rendered).toBe(false)
      expect(await read(WORKFLOW)).toBe(render())
      expect(report.lines[0]).toContain('the visibility of the repository could not be read, so it is treated as public')
    })

    it('renders what sf ci generate renders: the same plan, whichever of the two asks', async () => {
      const manifest = await project(RUNNER_CI, { [WORKFLOW]: render() })
      const asked = await planDefinitionsAsked(manifest, root, facts('private'))
      const generated = planDefinitions(manifest, root, { visibilityAsked: true, visibility: 'private' })
      expect(asked).toEqual(generated)
    })

    it.each([
      ['a project that chose nothing', undefined],
      ['a project that chose GitHub', GITHUB_CI]
    ])('does not ask GitHub for the visibility for %s: the workflow is the one it always was', async (_name, ci) => {
      const manifest = await project(ci, { [WORKFLOW]: render() })
      const readFacts = jest.fn(async (): Promise<RepositoryFacts> => ({ source: 'github', visibility: 'public' }))
      const report = await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root, readFacts })
      expect(readFacts).not.toHaveBeenCalled()
      expect(report).toEqual({ rendered: false, paths: [WORKFLOW], lines: [] })
    })

    it('asks GitHub once for a project that placed work off GitHub-hosted runners', async () => {
      const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() })
      const readFacts = jest.fn(async (): Promise<RepositoryFacts> => ({ source: 'github', visibility: 'public' }))
      await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root, readFacts })
      expect(readFacts).toHaveBeenCalledTimes(1)
    })

    it('gives the warnings of a plan that puts the checks on this computer, so that sf update shows them before it asks', async () => {
      const manifest = await project(LOCAL_CI, { [WORKFLOW]: render() })
      const report = await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root, readFacts: facts('private') })
      expect(report.rendered).toBe(true)
      expect(report.lines.join('\n')).toContain('Warning: GitHub no longer validates')
      expect(report.lines.join('\n')).toContain('Warning: GitHub runs no validation of the pull-request-ready check')
    })

    it('says nothing, and writes nothing, for a project with no workflow', async () => {
      const manifest = await project(RUNNER_CI, {}, [], { structure: 'cli' })
      expect(await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root, readFacts: facts('public') })).toEqual({ rendered: false, paths: [], lines: [] })
    })
  })
})

describe('what the workflow files reach (L5)', () => {
  it('tells the files that name self-hosted or a declared machine from the ones that do not', async () => {
    const ci = { resources: { github: {}, local: {}, machines: [{ label: 'build-box', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] } }
    const manifest = await project(ci, { [WORKFLOW]: render() })
    expect(await existingWorkflowReach(root, manifest)).toEqual([{ path: WORKFLOW, lentMachine: false }])
    await writeFile(path.join(root, WORKFLOW), render().replace('runs-on: ubuntu-latest', 'runs-on: [self-hosted, linux]'))
    expect(await existingWorkflowReach(root, manifest)).toEqual([{ path: WORKFLOW, lentMachine: true }])
    expect(reachLines(await existingWorkflowReach(root, manifest))[0]).toContain('still sends work to a lent machine')
  })

  it('does not read a workflow that resolves outside the project, nor one that is not there', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'sf-definitions-outside-'))
    try {
      await writeFile(path.join(outside, 'test.yml'), 'runs-on: self-hosted\n')
      const manifest = await project(LOCAL_CI, {})
      expect(await existingWorkflowReach(root, manifest)).toEqual([])
      await mkdir(path.join(root, '.github/workflows'), { recursive: true })
      await symlink(path.join(outside, 'test.yml'), path.join(root, WORKFLOW))
      expect(await existingWorkflowReach(root, manifest)).toEqual([])
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})
