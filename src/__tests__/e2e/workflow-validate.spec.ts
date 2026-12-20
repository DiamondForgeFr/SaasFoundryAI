import { spawnSync } from '../helpers/bounded-child'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { workflowConfigFromPreset } from '../../prompts/workflow.prompts'
import type { SaaSFoundryManifest } from '../../types'
import { writeManifest } from '../../utils'

const CLI_ROOT = resolve(__dirname, '../../..')

// #824 — validate looked for a `skills-optional/sf-tool-workflow-validator` skill that no
// version ships, then told a freshly generated project it came from an older release
describe('sf workflow validate through the compiled CLI', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sf-workflow-validate-'))
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  const validate = () => spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'validate'], { cwd: tempDir, encoding: 'utf8', env: { ...process.env, SF_SKILL_NO_WARN: '1' } })

  const harnessManifest = (projectUrl?: string): SaaSFoundryManifest => {
    const { workflow, aiRules } = workflowConfigFromPreset('solo', 'github-projects')
    return { version: '1.0.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow: { ...workflow, projectUrl }, aiRules }
  }

  it('validates a fresh solo workflow without claiming a missing validator skill', async () => {
    await writeManifest(tempDir, harnessManifest('https://github.com/users/octo/projects/1'))

    const run = validate()

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('Workflow configuration is valid')
    expect(run.stdout).toContain('the remote board is not queried')
    expect(run.stdout).not.toMatch(/validator skill|newer versions/)
  })

  it('fails on a workflow without a board and names the remediation', async () => {
    await writeManifest(tempDir, harnessManifest())

    const run = validate()

    expect(run.status).toBe(1)
    expect(run.stdout).toContain('No github-projects board attached (workflow.projectUrl is empty)')
    expect(run.stdout).toContain('Attach a board with `sf workflow use solo --project-url <url>`, or create one with `sf workflow use solo --create-board`.')
  })

  // #1432 — the CLI does not run the schema, so a hand-edited line setting is read as its default and reported here.
  describe('the line settings (#1432)', () => {
    const withLines = (workflow: Record<string, unknown>): SaaSFoundryManifest => {
      const manifest = harnessManifest('https://github.com/users/octo/projects/1')
      return { ...manifest, workflow: { ...manifest.workflow, ...workflow } } as unknown as SaaSFoundryManifest
    }

    it('accepts valid line settings', async () => {
      await writeManifest(
        tempDir,
        withLines({
          branchNaming: { feature: 'feature/{N}-{description}', milestone: 'milestone/{version}', stream: 'stream/{name}' },
          lines: { sync: 'merge', land: 'rebase', streams: [{ name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] }] }
        })
      )

      const run = validate()

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Workflow configuration is valid')
    })

    it('fails on a sync, a land, a stream and a pattern that do not hold, and names each', async () => {
      await writeManifest(
        tempDir,
        withLines({
          branchNaming: { stream: 'stream/name' },
          lines: { sync: 'squash', land: 'fast-forward', streams: [{ name: 'Sky', label: 'Sky' }] }
        })
      )

      const run = validate()

      expect(run.status).toBe(1)
      expect(run.stdout).toContain('workflow.lines.sync is "squash", which is not rebase or merge: the default (rebase) applies.')
      expect(run.stdout).toContain('workflow.lines.land is "fast-forward", which is not merge or rebase: the default (merge) applies.')
      expect(run.stdout).toContain('workflow.lines.streams[0].name is "Sky"')
      expect(run.stdout).toContain('workflow.branchNaming.stream is "stream/name"')
      expect(run.stdout).toContain('Set workflow.lines.sync to rebase or merge in .saasfoundry.json')
    })
  })

  // #1456 — the same for where the CI jobs may overflow: an unusable `ci.overflow` reads as "nothing overflows" and is reported here.
  describe('where the CI jobs may overflow (#1456)', () => {
    const withCi = (ci: unknown): SaaSFoundryManifest => ({ ...harnessManifest('https://github.com/users/octo/projects/1'), ci }) as unknown as SaaSFoundryManifest

    it('accepts github when loaded', async () => {
      await writeManifest(tempDir, withCi({ overflow: { to: 'github', when: 'loaded' } }))

      const run = validate()

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Workflow configuration is valid')
    })

    it('fails on a machine label that no ci.resources declares, and names the fix', async () => {
      await writeManifest(tempDir, withCi({ overflow: { to: 'mac-mini', when: 'loaded' } }))

      const run = validate()

      expect(run.status).toBe(1)
      expect(run.stdout).toContain('ci.overflow.to is "mac-mini", which names a machine, and no machine is declared in ci.resources.machines: the only target accepted is github')
      expect(run.stdout).toContain('Set ci.overflow.to to github in .saasfoundry.json, or remove ci.overflow.')
    })

    // #1479: a key the overflow never holds used to be ignored here
    it('fails on a key the overflow never holds, names it, and never echoes its value', async () => {
      await writeManifest(tempDir, withCi({ overflow: { to: 'github', when: 'loaded', host: '10.0.0.5' } }))

      const run = validate()

      expect(run.status).toBe(1)
      expect(run.stdout).toContain('ci.overflow carries "host", which the manifest never holds')
      expect(run.stdout + run.stderr).not.toContain('10.0.0.5')
    })

    it('accepts a machine label that ci.resources declares', async () => {
      await writeManifest(tempDir, withCi({ resources: { github: {}, local: {}, machines: [{ label: 'mac-mini', platform: 'macos', trusted: true }] }, overflow: { to: 'mac-mini', when: 'loaded' } }))

      const run = validate()

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Workflow configuration is valid')
    })
  })

  // #1415 — the rest of the ci block: a placement that does not hold reads as the default of its kind and is reported here, once.
  describe('where each kind of CI work runs (#1415)', () => {
    const withCi = (ci: unknown): SaaSFoundryManifest => ({ ...harnessManifest('https://github.com/users/octo/projects/1'), ci }) as unknown as SaaSFoundryManifest
    const occurrences = (text: string, part: string): number => text.split(part).length - 1

    it('accepts the placement a project records by default', async () => {
      await writeManifest(
        tempDir,
        withCi({ resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } })
      )

      const run = validate()

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Workflow configuration is valid')
    })

    it('fails on a placement that names a resource nobody declared, once, and names the fix', async () => {
      await writeManifest(tempDir, withCi({ placement: { prReady: 'mac-mini' } }))

      const run = validate()

      expect(run.status).toBe(1)
      expect(run.stdout).toContain('ci.placement.prReady is "mac-mini", which is not a declared resource (github, local)')
      expect(occurrences(run.stdout, 'ci.placement.prReady is "mac-mini"')).toBe(1)
    })

    it('fails on a machine that carries an address, names the key and never echoes the value', async () => {
      await writeManifest(tempDir, withCi({ resources: { machines: [{ label: 'mac-mini', platform: 'macos', trusted: true, host: '192.0.2.7' }] } }))

      const run = validate()

      expect(run.status).toBe(1)
      expect(run.stdout).toContain('host')
      expect(run.stdout).not.toContain('192.0.2.7')
    })
  })
})
