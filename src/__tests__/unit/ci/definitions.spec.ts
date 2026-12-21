import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import { applyDefinitions, needsGeneration, outcomeLines, planDefinitions, renderPlacedWorkflows, workflowTargets } from '../../../ci/definitions'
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
    await renderPlacedWorkflows({ projectRoot: root, manifest, liveRoot: root })
    expect(await read(WORKFLOW)).toBe(render())
  })
})
