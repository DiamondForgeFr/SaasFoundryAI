import { lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { updateCommand } from '../../../commands/update'
import { resolveCliChannel } from '../../../cli-channel'
import { classifyProjectCapabilities } from '../../../project-capabilities'
import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { sha256 } from '../../../scaffold/technical-stack.planner'
import { TECHNICAL_TRANSITION_JOURNAL } from '../../../scaffold/technical-stack.transaction'
import { manifestSchemaUrl, type SaaSFoundryManifest } from '../../../types'
import { version as cliVersion } from '../../../../package.json'

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils'),
  checkNodeVersion: jest.fn()
}))

jest.mock('ora', () => () => {
  const spinner: Record<string, unknown> = { text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() }
  spinner.start = jest.fn(() => spinner)
  return spinner
})

const harnessManifest = (): SaaSFoundryManifest => ({
  $schema: manifestSchemaUrl,
  manifestVersion: 2,
  version: cliVersion,
  generatedAt: '2026-01-01T00:00:00.000Z',
  structure: 'cli',
  projectName: 'acme',
  mainBranch: 'main',
  workflow: { tool: 'none' },
  modules: { harness: { version: 1, managed: true }, advancedSkills: [] },
  fileHashes: {}
})

const stackManifest = (): SaaSFoundryManifest => ({
  ...harnessManifest(),
  structure: 'monorepo',
  workflow: undefined,
  modules: {
    harness: { version: 1, managed: false },
    email: { provider: 'none', version: 1 },
    s3Setup: 'manual',
    dbSetup: 'manual',
    includeAnalytics: false,
    advancedSkills: []
  }
})

/**
 * A whole `sf update` profile transition. Alone it takes 40 s to 2 minutes; a full `npm test`
 * beside Docker builds took it past the former 120 s budget (#892), and on 2026-11-09, at a load
 * average of 40 to 76 on 10 cores, it went past 300 s (#1205). The budget is for a loaded machine,
 * not a fast one, and it applies to every test of the file: the first preview also pays for loading
 * the update command and rendering the stack, and a preview that overruns keeps writing to the next
 * test's captured stdout.
 *
 * Why a wider budget rather than running this file, update.legacy-adoption and
 * scaffold/technical-stack.adoption serially (#1205): the time they lose on a loaded runner is the
 * machine's, not each other's. There they ran beside the 50 other integration files on Jest's 9
 * workers, the unit job's 9 more, and other pipelines and agents. Serializing the three removes two
 * busy processes out of 40 to 76 runnable ones, and lengthens the job by two of them on every run
 * (the whole integration job takes 150 to 290 s when green). A wider budget costs nothing when the
 * tests pass, and only delays the report of a test that really hangs.
 */
const FULL_TRANSITION_BUDGET_MS = 600_000
jest.setTimeout(FULL_TRANSITION_BUDGET_MS)

describe('updateCommand profile transition', () => {
  let projectDir: string
  let originalCwd: string
  let originalExitCode: typeof process.exitCode

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-profile-transition-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    originalExitCode = process.exitCode
    await mkdir(projectDir, { recursive: true })
    process.chdir(projectDir)
  })

  afterEach(async () => {
    process.exitCode = originalExitCode
    process.chdir(originalCwd)
    // A timed-out transition may still be writing here: retry instead of failing on ENOTEMPTY (#892)
    await rm(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    jest.restoreAllMocks()
  })

  const technicalOptions = {
    targetProfile: 'full',
    nonInteractive: true,
    projectDescription: 'Acme application',
    structure: 'monorepo' as const,
    dbSetup: 'manual' as const,
    emailService: 'none' as const,
    s3Setup: 'manual' as const,
    analytics: false,
    pwa: true
  }

  async function writeEmptyTransitionJournal(manifestBytes: Buffer, state: 'applying' | 'committed', afterBytes = Buffer.from('different-manifest')): Promise<void> {
    const root = await lstat('.', { bigint: true })
    await writeFile(
      TECHNICAL_TRANSITION_JOURNAL,
      `${JSON.stringify({
        version: 1,
        sequence: 0,
        transactionId: '00000000-0000-4000-8000-000000000001',
        planFingerprint: 'recovery-test',
        state,
        root: { dev: String(root.dev), ino: String(root.ino) },
        manifest: {
          path: '.saasfoundry.json',
          beforeSha256: state === 'committed' ? sha256(Buffer.from('before-manifest')) : sha256(manifestBytes),
          afterSha256: state === 'committed' ? sha256(manifestBytes) : sha256(afterBytes)
        },
        createdFiles: [],
        createdDirectories: [],
        plannedFiles: [],
        plannedDirectories: []
      })}\n`
    )
  }

  it('emits one versioned JSON preview and leaves a harness project byte-identical', async () => {
    const workflow = { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', issueTypes: [{ name: 'sf-epic' }] }
    const before = Buffer.from(JSON.stringify({ ...harnessManifest(), workflow }, null, 2))
    await writeFile('.saasfoundry.json', before)
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ ...technicalOptions, dryRun: true, json: true })

    const report = JSON.parse(chunks.join(''))
    expect(report).toMatchObject({
      version: 1,
      mutated: false,
      // #1533 — the transition commits migration 006 as well, so its preview says what follows on the board
      spikeType: { addedToManifest: true, board: 'to-check', organisation: 'FakeOrg' },
      profileTransition: { status: 'ready', targetProfile: 'full', resultCapabilities: { effectiveProfile: 'full' }, plan: { version: 1, mutated: false, topology: 'monorepo' } }
    })
    expect(await readFile('.saasfoundry.json')).toEqual(before)
    await expect(readFile('package.json')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('turns the canonical bare JSON preview into an executable structured remediation', async () => {
    await writeFile('.saasfoundry.json', JSON.stringify(harnessManifest(), null, 2))
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ targetProfile: 'full', dryRun: true, json: true })

    expect(JSON.parse(chunks.join(''))).toMatchObject({
      version: 1,
      mutated: false,
      profileTransition: {
        status: 'blocked',
        reasonCode: 'technical-choices-required',
        remediation: [expect.objectContaining({ command: expect.stringContaining('--structure monorepo') })]
      }
    })
  })

  it('reports a blocked collision without changing the project', async () => {
    const before = Buffer.from(JSON.stringify(harnessManifest(), null, 2))
    await writeFile('.saasfoundry.json', before)
    await writeFile('package.json', '{"private":false}\n')
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ ...technicalOptions, dryRun: true, json: true })

    const report = JSON.parse(chunks.join(''))
    expect(report.profileTransition).toMatchObject({ status: 'blocked', reasonCode: 'technical-path-conflicts', plan: { canApply: false } })
    expect(report.profileTransition.plan.paths).toContainEqual(expect.objectContaining({ path: 'package.json', action: 'conflict' }))
    expect(await readFile('.saasfoundry.json')).toEqual(before)
    expect(await readFile('package.json', 'utf8')).toBe('{"private":false}\n')
  })

  it('uses the harness addition path for a stack project preview', async () => {
    const before = Buffer.from(JSON.stringify(stackManifest(), null, 2))
    await writeFile('.saasfoundry.json', before)
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ targetProfile: 'full', dryRun: true, json: true })

    expect(JSON.parse(chunks.join(''))).toMatchObject({
      profileTransition: { status: 'ready', currentCapabilities: { effectiveProfile: 'stack' }, resultCapabilities: { effectiveProfile: 'full' } },
      moduleAddition: { selected: ['harness'] }
    })
    expect(await readFile('.saasfoundry.json')).toEqual(before)
  })

  it('blocks profile promotion from a multirepo child projection', async () => {
    const child = harnessManifest()
    child.projectName = 'acme-api'
    child.projection = { kind: 'multirepo-child', rootProjectName: 'acme', app: 'api' }
    await writeFile('.saasfoundry.json', JSON.stringify(child, null, 2))
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ ...technicalOptions, dryRun: true, json: true })

    expect(JSON.parse(chunks.join('')).profileTransition).toMatchObject({ status: 'blocked', reasonCode: 'multirepo-child-projection', currentCapabilities: { effectiveProfile: 'projection' } })
    await expect(readFile('package.json')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('blocks profile promotion from a legacy multirepo child without a projection marker', async () => {
    const child = harnessManifest()
    child.projectName = 'acme-web'
    child.mainBranch = 'main'
    child.workflow = undefined
    await writeFile('.saasfoundry.json', JSON.stringify(child, null, 2))
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ ...technicalOptions, dryRun: true, json: true })

    expect(JSON.parse(chunks.join('')).profileTransition).toMatchObject({ status: 'blocked', reasonCode: 'multirepo-child-projection' })
    await expect(readFile('package.json')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a linked manifest without modifying its external target', async () => {
    const outside = join(tmpdir(), `sf-linked-manifest-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
    const before = Buffer.from(JSON.stringify(stackManifest(), null, 2))
    await writeFile(outside, before)
    await symlink(outside, '.saasfoundry.json')

    await expect(updateCommand({ targetProfile: 'full', dryRun: true, json: true })).rejects.toThrow('regular, non-linked')
    expect(await readFile(outside)).toEqual(before)
    await rm(outside, { force: true })
  })

  it('shares the manifest lock with other supported project writers', async () => {
    const before = Buffer.from(JSON.stringify(stackManifest(), null, 2))
    await writeFile('.saasfoundry.json', before)
    await writeFile('.saasfoundry.agents.lock', 'another supported writer')

    await expect(updateCommand({ nonInteractive: true })).rejects.toThrow('Another manifest or agent configuration update is in progress')
    expect(await readFile('.saasfoundry.json')).toEqual(before)
  })

  it('blocks a harness preview when a workflow destination is linked outside the project', async () => {
    const before = Buffer.from(JSON.stringify(stackManifest(), null, 2))
    const outside = join(tmpdir(), `sf-harness-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await mkdir(outside, { recursive: true })
    await writeFile('.saasfoundry.json', before)
    await symlink(outside, '.github')
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ targetProfile: 'full', dryRun: true, json: true })

    expect(JSON.parse(chunks.join('')).profileTransition).toMatchObject({ status: 'blocked', reasonCode: 'unsafe-harness-path' })
    expect(await readFile('.saasfoundry.json')).toEqual(before)
    await expect((await import('node:fs/promises')).readdir(outside)).resolves.toEqual([])
    await rm(outside, { recursive: true, force: true })
  })

  it.each(['unknown', 'inconsistent'] as const)('blocks the harness compatibility spelling when capabilities are %s', async (state) => {
    const manifest = stackManifest()
    if (state === 'unknown') {
      delete manifest.modules!.harness
    } else {
      manifest.workflow = { tool: 'none' }
    }
    const before = Buffer.from(JSON.stringify(manifest, null, 2))
    await writeFile('.saasfoundry.json', before)
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ addModules: 'harness', dryRun: true, json: true, nonInteractive: true })

    expect(JSON.parse(chunks.join('')).profileTransition).toMatchObject({ status: 'blocked', currentCapabilities: { effectiveProfile: state } })
    expect(await readFile('.saasfoundry.json')).toEqual(before)
  })

  it('includes legacy template conflicts in a stack-to-full preview without overwriting them', async () => {
    const manifest = stackManifest()
    manifest.version = '0.9.0'
    manifest.fileHashes = { 'package.json': 'old-generated-baseline' }
    await writeFile('.saasfoundry.json', JSON.stringify(manifest, null, 2))
    await writeFile('package.json', '{"private":false,"user":"edit"}\n')
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ targetProfile: 'full', dryRun: true, json: true, nonInteractive: true, conflictStrategy: 'replace' })

    const report = JSON.parse(chunks.join(''))
    expect(report.profileTransition).toMatchObject({ status: 'ready', currentCapabilities: { effectiveProfile: 'stack' } })
    expect(report.templateUpdate).toMatchObject({ status: 'would-apply', conflict: expect.arrayContaining(['package.json']) })
    expect(await readFile('package.json', 'utf8')).toBe('{"private":false,"user":"edit"}\n')
  })

  it('keeps stdout JSON-only for a regular update preview without a target profile', async () => {
    await writeFile('.saasfoundry.json', JSON.stringify(stackManifest(), null, 2))
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ dryRun: true, json: true, nonInteractive: true })

    expect(JSON.parse(chunks.join(''))).toMatchObject({ version: 1, mutated: false, templateUpdate: { status: 'up-to-date' } })
    expect(chunks.join('').trimStart().startsWith('{')).toBe(true)
    expect(chunks.join('')).not.toContain('<sf-update-dry-run-report>')
  })

  // #859 — two runs of the same version planned different templates; the report now says which CLI ran.
  it('names the channel of the CLI that produced the preview', async () => {
    await writeFile('.saasfoundry.json', JSON.stringify(stackManifest(), null, 2))
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ dryRun: true, json: true, nonInteractive: true })

    const report = JSON.parse(chunks.join(''))
    // The suite runs from this repository, which is a development checkout.
    expect(report.cliChannel).toEqual(resolveCliChannel())
    expect(report.cliChannel.channel).toBe('checkout')
  })

  it('previews credentialed modules as JSON without prompting for secrets', async () => {
    await writeFile('.saasfoundry.json', JSON.stringify(stackManifest(), null, 2))
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ dryRun: true, json: true, addModules: 'email,analytics' })

    expect(JSON.parse(chunks.join(''))).toMatchObject({
      version: 1,
      mutated: false,
      moduleAddition: {
        selected: ['email', 'analytics'],
        email: { configured: false },
        requiredForApply: ['SF_UPDATE_MAILERSEND_API_KEY']
      }
    })
  })

  it('lists the non-secret choices and secret environment variables required by module apply', async () => {
    await writeFile('.saasfoundry.json', JSON.stringify(stackManifest(), null, 2))
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ dryRun: true, json: true, addModules: 'storage,sf-skill-atlassian,srs' })

    const report = JSON.parse(chunks.join(''))
    expect(report.moduleAddition.storage).toBeUndefined()
    expect(report.moduleAddition.requiredForApply).toEqual(
      expect.arrayContaining(['--s3-setup', '--atlassian-email', 'SF_UPDATE_ATLASSIAN_API_TOKEN', '--atlassian-site', '--atlassian-cloud-id', 'SF_UPDATE_NOTION_API_TOKEN', '--srs-parent-page-input'])
    )
  })

  it('blocks a non-interactive apply with omitted technical choices before mutation', async () => {
    const before = Buffer.from(JSON.stringify(harnessManifest(), null, 2))
    await writeFile('.saasfoundry.json', before)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ targetProfile: 'full', nonInteractive: true, dbSetup: 'manual', emailService: 'none', s3Setup: 'manual' })

    expect(process.exitCode).toBe(1)
    expect(await readFile('.saasfoundry.json')).toEqual(before)
    await expect(readFile('package.json')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports pending recovery in a read-only preview and keeps the recovery artifact', async () => {
    const before = Buffer.from(JSON.stringify(harnessManifest(), null, 2))
    await writeFile('.saasfoundry.json', before)
    await writeFile(TECHNICAL_TRANSITION_JOURNAL, '{"pending":true}\n')
    const chunks: string[] = []
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    jest.spyOn(console, 'error').mockImplementation(() => {})

    await updateCommand({ ...technicalOptions, dryRun: true, json: true })

    expect(JSON.parse(chunks.join('')).profileTransition).toMatchObject({ status: 'blocked', reasonCode: 'technical-recovery-required' })
    expect(await readFile(TECHNICAL_TRANSITION_JOURNAL, 'utf8')).toBe('{"pending":true}\n')
    expect(await readFile('.saasfoundry.json')).toEqual(before)
  })

  it(
    'atomically adopts the technical stack and commits a full-profile manifest',
    async () => {
      const before = Buffer.from(JSON.stringify(harnessManifest(), null, 2))
      await writeFile('.saasfoundry.json', before)
      await writeEmptyTransitionJournal(before, 'applying')
      jest.spyOn(console, 'log').mockImplementation(() => {})

      await updateCommand(technicalOptions)

      const manifest = JSON.parse(await readFile('.saasfoundry.json', 'utf8')) as SaaSFoundryManifest
      expect(classifyProjectCapabilities(manifest).effectiveProfile).toBe('full')
      expect(manifest.structure).toBe('monorepo')
      expect(manifest.modules).toMatchObject({
        harness: { managed: true },
        email: { provider: 'none' },
        dbSetup: 'manual',
        s3Setup: 'manual',
        includeAnalytics: false
      })
      expect(await readFile('package.json', 'utf8')).toContain('"name": "acme"')
      expect(await readFile('apps/api/package.json', 'utf8')).toContain('"name": "acme-api"')
      expect(await readFile('apps/web/package.json', 'utf8')).toContain('"name": "acme-web"')
      await expect(readFile(TECHNICAL_TRANSITION_JOURNAL)).rejects.toMatchObject({ code: 'ENOENT' })
    },
    FULL_TRANSITION_BUDGET_MS
  )

  it(
    'migrates a legacy harness manifest inside the atomic full-profile commit',
    async () => {
      const legacy = harnessManifest()
      delete legacy.modules!.harness!.managed
      legacy.workflow = { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', issueTypes: [{ name: 'sf-epic' }] }
      await writeFile('.saasfoundry.json', JSON.stringify(legacy, null, 2))
      const log = jest.spyOn(console, 'log').mockImplementation(() => {})

      await updateCommand(technicalOptions)

      // #1533 — migration 006 is committed here too, and no later update runs it: its board side is said now, with no call to GitHub in a scripted run.
      const logged = log.mock.calls.map((call) => call.join(' ')).join('\n')
      expect(logged).toContain('Added sf-spike to workflow.issueTypes')
      expect(logged).toContain('gh api --method POST orgs/FakeOrg/issue-types')

      const manifest = JSON.parse(await readFile('.saasfoundry.json', 'utf8')) as SaaSFoundryManifest & { modules: Record<string, unknown> }
      expect(manifest.manifestVersion).toBe(targetManifestVersion())
      expect(manifest.$schema).toBe(manifestSchemaUrl)
      expect(manifest.modules.harness).toMatchObject({ managed: true })
      expect(classifyProjectCapabilities(manifest).effectiveProfile).toBe('full')
      // #1415 — migration 005 runs in the same commit: the project leaves it with the default placement of the CI.
      expect(manifest.ci).toEqual({
        resources: { github: {}, local: {} },
        policy: { mode: 'fixed' },
        placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' }
      })
    },
    FULL_TRANSITION_BUDGET_MS
  )

  // #1577 — the transition commits migration 007 as well, and no later update runs it: what follows the key is brought to it at once
  it(
    'brings the files of a Jira project to the key read in its old URL',
    async () => {
      const manifest = harnessManifest()
      manifest.workflow = {
        tool: 'jira',
        projectUrl: 'https://your-domain.atlassian.net/browse/ABC',
        workingBranch: 'develop',
        commitFormat: { pattern: 'type(#N): description', requireTicket: true, types: ['feat', 'fix'] }
      }
      const before = JSON.stringify(manifest, null, 2)
      await writeFile('.saasfoundry.json', before)
      const printed: string[] = []
      jest.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => void printed.push(parts.join(' ')))
      jest.spyOn(console, 'error').mockImplementation(() => {})
      const written = jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => printed.push(String(chunk)) > 0) as typeof process.stdout.write)

      await updateCommand({ ...technicalOptions, dryRun: true, json: true })
      expect(JSON.parse(printed.join('')).ticketKey).toMatchObject({ projectKey: 'ABC', fromUrl: true, urlRemoved: true })
      expect(await readFile('.saasfoundry.json', 'utf8')).toBe(before)
      written.mockRestore()

      await updateCommand(technicalOptions)
      const after = JSON.parse(await readFile('.saasfoundry.json', 'utf8')) as SaaSFoundryManifest
      expect(classifyProjectCapabilities(after).effectiveProfile).toBe('full')
      expect(after.workflow).toMatchObject({ ticketKey: { style: 'key', projectKey: 'ABC' }, commitFormat: { pattern: 'type(N): description' } })
      expect(after.workflow).not.toHaveProperty('projectUrl')
      expect(await readFile('commitlint.config.mjs', 'utf8')).toContain('ABC')
      // The stack is rendered with the key: the step finds the rest, and says what became of the URL
      expect(printed.join('\n')).toContain('Removed workflow.projectUrl')
      expect(printed.join('\n')).not.toMatch(/your-domain|atlassian\.net/)
    },
    FULL_TRANSITION_BUDGET_MS
  )

  it(
    'keeps the placement of the CI a project recorded through the full-profile commit (#1415)',
    async () => {
      const recorded: NonNullable<SaaSFoundryManifest['ci']> = {
        resources: { github: { plan: 'free' }, local: {} },
        policy: { mode: 'fixed', resource: 'github' },
        placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' },
        overflow: { to: 'github', when: 'loaded' }
      }
      await writeFile('.saasfoundry.json', JSON.stringify({ ...harnessManifest(), manifestVersion: targetManifestVersion(), ci: recorded }, null, 2))
      jest.spyOn(console, 'log').mockImplementation(() => {})

      await updateCommand(technicalOptions)

      const manifest = JSON.parse(await readFile('.saasfoundry.json', 'utf8')) as SaaSFoundryManifest
      expect(classifyProjectCapabilities(manifest).effectiveProfile).toBe('full')
      expect(manifest.ci).toEqual(recorded)
    },
    FULL_TRANSITION_BUDGET_MS
  )

  it('cleans a committed recovery journal before returning an already-full no-op', async () => {
    const full = stackManifest()
    full.modules!.harness = { version: 1, managed: true }
    full.workflow = { tool: 'none' }
    const bytes = Buffer.from(JSON.stringify(full, null, 2))
    await writeFile('.saasfoundry.json', bytes)
    await writeEmptyTransitionJournal(bytes, 'committed')
    jest.spyOn(console, 'log').mockImplementation(() => {})

    await updateCommand({ targetProfile: 'full', nonInteractive: true })

    await expect(readFile(TECHNICAL_TRANSITION_JOURNAL)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile('.saasfoundry.json')).toEqual(bytes)
  })

  it('recovers an interrupted technical transaction before an ordinary update mutates the manifest', async () => {
    const before = Buffer.from(JSON.stringify(stackManifest(), null, 2))
    await writeFile('.saasfoundry.json', before)
    await writeEmptyTransitionJournal(before, 'applying')
    jest.spyOn(console, 'log').mockImplementation(() => {})

    await updateCommand({ nonInteractive: true })

    await expect(readFile(TECHNICAL_TRANSITION_JOURNAL)).rejects.toMatchObject({ code: 'ENOENT' })
    const manifest = JSON.parse(await readFile('.saasfoundry.json', 'utf8')) as SaaSFoundryManifest
    expect(manifest.manifestVersion).toBe(targetManifestVersion())
    expect(classifyProjectCapabilities(manifest).effectiveProfile).toBe('stack')
  })

  it('validates technical enums before reading a project manifest', async () => {
    await expect(updateCommand({ structure: 'monorep' as never })).rejects.toThrow(/Invalid --structure/)
  })
})
