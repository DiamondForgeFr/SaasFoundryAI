import { spawnSync } from '../helpers/bounded-child'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { workflowConfigFromPreset, WORKFLOW_PRESETS } from '../../prompts/workflow.prompts'
import { writeManifest } from '../../utils'
import type { WorkflowConfig } from '../../types'

const CLI_ROOT = resolve(__dirname, '../../..')
// Drop the colour codes so the assertions read the text a terminal shows.
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '')

// #1249 — sf workflow show printed `0: [object Object]` for each status
describe('sf workflow show through the compiled CLI', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sf-workflow-show-'))
  })
  afterEach(async () => rm(tempDir, { recursive: true, force: true }))

  const withWorkflow = (workflow: WorkflowConfig) => writeManifest(tempDir, { version: '1.0.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow })
  const sf = (...args: string[]) =>
    spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), ...args], { cwd: tempDir, encoding: 'utf8', env: { ...process.env, SF_SKILL_NO_WARN: '1', NO_COLOR: '1' } })
  /** The lines under the "Workflow Statuses" heading, up to the blank line that ends them. */
  const statusLines = (stdout: string) =>
    plain(stdout)
      .split('Workflow Statuses')[1]
      .trim()
      .split('\n')
      .map((entry) => entry.trim())

  it.each([
    ['Team', 'saasfoundry' as const],
    ['Solo', 'solo' as const]
  ])('lists the statuses of the %s preset by name, in order', async (_label, preset) => {
    await withWorkflow(workflowConfigFromPreset(preset, 'github-projects').workflow)
    const run = sf('workflow', 'show')

    expect(run.status).toBe(0)
    expect(run.stdout).not.toContain('[object Object]')
    expect(plain(run.stdout)).toContain(`Template: ${WORKFLOW_PRESETS[preset].name}`)
    expect(plain(run.stdout)).toContain('Working branch:')
    expect(statusLines(run.stdout)).toEqual(WORKFLOW_PRESETS[preset].statuses.map((status, index) => `${index + 1}. ${status.name}`))
  })

  it('keeps the spelling of the manifest', async () => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await withWorkflow({ ...workflow, statuses: ['Backlog', 'In progress', 'AI testing', 'In review', 'Done'].map((name) => ({ name })) })

    expect(statusLines(sf('workflow', 'show').stdout)).toEqual(['1. Backlog', '2. In progress', '3. AI testing', '4. In review', '5. Done'])
  })

  it('says no status is recorded instead of printing nothing', async () => {
    await withWorkflow({ tool: 'github-projects', workingBranch: 'develop', prTargetBranch: 'develop' })

    expect(statusLines(sf('workflow', 'show').stdout)).toEqual(['(none recorded)'])
  })

  /** The lines under the "AI Development Rules" heading, up to the next heading. */
  const ruleLines = (stdout: string) =>
    plain(stdout)
      .split('AI Development Rules')[1]
      .split('📊')[0]
      .trim()
      .split('\n')
      .map((entry) => entry.trim())

  // #1296 — the heading stood alone when the manifest declared no aiRules
  it.each([
    ['no aiRules block', undefined],
    ['an empty aiRules block', {}]
  ])('says the AI rules are not set, and how to set them, for %s', async (_label, aiRules) => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(tempDir, { version: '1.0.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow, aiRules })
    const run = sf('workflow', 'show')

    expect(run.status).toBe(0)
    expect(ruleLines(run.stdout)).toEqual(['Not set. Run `sf workflow set-ai-rules` to choose them.'])
  })

  it('lists the declared AI rules under their heading', async () => {
    const { workflow, aiRules } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(tempDir, { version: '1.0.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow, aiRules })

    expect(ruleLines(sf('workflow', 'show').stdout)).toContain('✅ Always create branch from working')
  })

  it('says a template without AI rules does not set them', async () => {
    await mkdir(join(tempDir, '.claude', 'workflows'), { recursive: true })
    await writeFile(join(tempDir, '.claude', 'workflows', 'bare.json'), JSON.stringify({ name: 'bare', tool: 'github-projects', workingBranch: 'develop', prTargetBranch: 'develop' }))
    const run = spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'show-template', 'bare'], {
      cwd: tempDir,
      encoding: 'utf8',
      env: { ...process.env, HOME: tempDir, SF_SKILL_NO_WARN: '1', NO_COLOR: '1' }
    })

    expect(run.status).toBe(0)
    expect(ruleLines(run.stdout)).toEqual(['Not set in this template. Apply it with `sf workflow use`, then run `sf workflow set-ai-rules`.'])
  })

  // #1417 — the gate it shows is the check the placement runs: the local statuses, or the required checks of the base branch on GitHub
  describe('the check that makes a pull request ready, where the placement puts it', () => {
    const withPlacement = async (ci: unknown, requiredStatuses: string[] = ['local-unit']) => {
      const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
      await writeManifest(tempDir, {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        structure: 'cli',
        projectName: 'external',
        workflow: { ...workflow, localCi: { requiredStatuses } },
        ...(ci === undefined ? {} : { ci })
      } as never)
    }
    const gateLines = (stdout: string) =>
      plain(stdout)
        .split('\n')
        .filter((line) => /gate:|^ {2}- local-/.test(line))

    it('lists the required statuses of a project that records no placement, as before', async () => {
      await withPlacement(undefined, ['local-unit', 'local-lint'])
      expect(gateLines(sf('workflow', 'show').stdout)).toEqual(['Local CI gate: 2 statuses from workflow.localCi.requiredStatuses', '  - local-unit', '  - local-lint'])
    })

    it('names the required checks of the base branch for a check placed on GitHub, and lists no local status', async () => {
      await withPlacement({ placement: { prReady: 'github' } })
      expect(gateLines(sf('workflow', 'show').stdout)).toEqual(['Pull-request-ready gate: the required checks of the base branch on GitHub (ci.placement.prReady: github)'])
    })

    it('says where the statuses are published from, and lists them, for a machine an executor drives', async () => {
      await withPlacement({ resources: { machines: [{ label: 'mac-mini', platform: 'macos', trusted: true }] }, placement: { prReady: 'mac-mini' } })
      expect(gateLines(sf('workflow', 'show').stdout)).toEqual([
        'Local CI gate: 1 status from workflow.localCi.requiredStatuses, published from mac-mini (ci.placement.prReady: mac-mini)',
        '  - local-unit'
      ])
    })
  })

  it('prints the same workflow line in sf status --agent-friendly', async () => {
    await withWorkflow(workflowConfigFromPreset('solo', 'github-projects').workflow)
    const run = sf('status', '--agent-friendly', '--no-network')

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('- workflow: github-projects (SaaSFoundry Solo: Backlog → In Progress → AI Testing → In Review → Done)\n')
  })
})
