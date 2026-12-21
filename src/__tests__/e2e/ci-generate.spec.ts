import { spawnSync } from '../helpers/bounded-child'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../builders/impact-validation'
import { hashFileContent } from '../../utils'

const CLI_ROOT = resolve(__dirname, '../../..')
const WORKFLOW = '.github/workflows/test.yml'

const LOCAL_CI = { resources: { github: {}, local: {} }, policy: { mode: 'fixed', resource: 'local' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'local', release: 'local' } }

// #1419 (FR-CIP-005) — `sf ci generate` through the compiled CLI, in a child with no terminal on either end: what a coding agent and a script see. It writes the
// workflow the placement gives, shows what it would write on --dry-run, and refuses (exit 2, nothing written) while the placement does not hold. One CLI run per `it`.
describe('sf ci generate through the compiled CLI (#1419)', () => {
  let tempDir: string
  let legacy: string

  beforeAll(async () => {
    legacy = renderValidationWorkflow(await readValidationWorkflowTemplate(), { profile: 'monorepo', mainBranch: 'master', workingBranch: 'develop', workflow: { workingBranch: 'develop' } })
  })

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sf-ci-generate-e2e-'))
    spawnSync('git', ['init', '-q'], { cwd: tempDir, encoding: 'utf8' })
    await mkdir(join(tempDir, '.github/workflows'), { recursive: true })
    await writeFile(join(tempDir, WORKFLOW), legacy)
    await writeManifest(LOCAL_CI)
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  const writeManifest = (ci: unknown) =>
    writeFile(
      join(tempDir, '.saasfoundry.json'),
      `${JSON.stringify(
        {
          version: '1.6.0',
          manifestVersion: 5,
          generatedAt: '2026-01-01T00:00:00.000Z',
          structure: 'monorepo',
          projectName: 'shop',
          mainBranch: 'master',
          workflow: { tool: 'none', workingBranch: 'develop' },
          ci,
          fileHashes: { [WORKFLOW]: hashFileContent(legacy) }
        },
        null,
        2
      )}\n`
    )
  const workflow = () => readFile(join(tempDir, WORKFLOW), 'utf8')
  const sf = (...args: string[]) => spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'ci', ...args], { cwd: tempDir, encoding: 'utf8', env: { ...process.env, SF_SKILL_NO_WARN: '1' } })

  it('writes the workflow the placement gives, says where each kind of work runs, and exits 0', async () => {
    const run = sf('generate')

    expect(run.status).toBe(0)
    expect(run.stdout).toMatch(/pull-request-ready check\s+this computer \(not in the workflow\)/)
    expect(run.stdout).toContain('GitHub waits for these commit statuses on the pull request: AI testing / Local CI')
    expect(run.stdout).toContain(`${WORKFLOW}: written`)
    const written = await workflow()
    expect(written).not.toBe(legacy)
    expect(written).toContain('local_statuses:')
  })

  it('shows what it would write with --dry-run, as a versioned object with --json, and writes nothing', async () => {
    const run = sf('generate', '--dry-run', '--json')

    expect(run.status).toBe(0)
    const report = JSON.parse(run.stdout)
    expect(report.definitionsVersion).toBe(1)
    expect(report.dryRun).toBe(true)
    expect(report.written).toBe(false)
    expect(report.places.prReady).toContain('this computer')
    expect(report.localStatuses).toEqual(['AI testing / Local CI'])
    expect(await workflow()).toBe(legacy)
  })

  it('refuses with exit 2 and writes nothing while the placement does not hold', async () => {
    await writeManifest({ ...LOCAL_CI, placement: { ...LOCAL_CI.placement, prReady: 'mac-mini' } })

    const run = sf('generate')

    expect(run.status).toBe(2)
    expect(run.stdout).toContain('The CI definitions cannot be generated from the placement as it stands:')
    expect(run.stdout).toContain('ci.placement.prReady')
    expect(await workflow()).toBe(legacy)
    expect(existsSync(join(tempDir, `${WORKFLOW}.saasfoundry.new`))).toBe(false)
  })

  it('leaves a workflow edited by hand as it is and puts the render in a sidecar, exit 0', async () => {
    await writeFile(join(tempDir, WORKFLOW), `${legacy}# ours\n`)

    const run = sf('generate')

    expect(run.status).toBe(0)
    expect(run.stdout).toContain(`${WORKFLOW}: edited by hand: not overwritten`)
    expect(await workflow()).toBe(`${legacy}# ours\n`)
    expect(await readFile(join(tempDir, `${WORKFLOW}.saasfoundry.new`), 'utf8')).toContain('local_statuses:')
  })

  it('stops with exit 1 when the checkout has no manifest', async () => {
    await rm(join(tempDir, '.saasfoundry.json'))

    const run = sf('generate')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('there is no .saasfoundry.json in this checkout')
  })
})
