import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  DEPENDENCY_POLICY_FILE,
  DEPENDENCY_POLICY_MODULE,
  DEPENDENCY_SCAN_SCRIPT,
  DEPENDENCY_SECURITY_TRACKED_PATHS,
  DEPENDENCY_WORKFLOW_FILE,
  dependencySecurityTemplatePath,
  installDependencySecurity,
  installedDependencySecurity,
  renderDependencySecurityFiles,
  renderDependencySecurityWorkflow,
  resolveSecurityBranches
} from '../../../installers/dependency-security'
import { assertHarnessWritePathsSafe, computeHarnessFileHashes, installHarness, isHarnessTrackedPath } from '../../../installers/harness.installer'
import { addDependencySecurity } from '../../../installers/harness.migrations'
import type { SaaSFoundryManifest } from '../../../types'
import { hashFileContent } from '../../../utils'

const LOCK = JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' } } })

const harnessManifest = (overrides: Partial<SaaSFoundryManifest> = {}): SaaSFoundryManifest => ({
  version: '1.4.0',
  generatedAt: '2026-12-04T00:00:00Z',
  structure: 'cli',
  projectName: 'acme',
  modules: { harness: { version: 5, managed: true } },
  workflow: { tool: 'github-projects', workingBranch: 'develop', prTargetBranch: 'develop' },
  fileHashes: {},
  ...overrides
})

const scaffoldManifest = (overrides: Partial<SaaSFoundryManifest> = {}): SaaSFoundryManifest =>
  harnessManifest({
    structure: 'monorepo',
    modules: { email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [], harness: { version: 5, managed: true } },
    ...overrides
  })

describe('the dependency security deposit', () => {
  let dir: string
  let logSpy: jest.SpyInstance

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-dependency-install-'))
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(async () => {
    logSpy.mockRestore()
    await rm(dir, { recursive: true, force: true })
  })

  const put = async (path: string, content: string): Promise<void> => {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  const read = (path: string): Promise<string> => readFile(join(dir, path), 'utf8')
  const output = (): string => logSpy.mock.calls.flat().join('\n')

  describe('the files', () => {
    it('are the script, its policy module, the workflow and the project-owned policy, byte for byte from the templates', async () => {
      const files = await renderDependencySecurityFiles({ mainBranch: 'master', workingBranch: 'develop' })

      expect(files.map((file) => [file.path, file.userOwned])).toEqual([
        [DEPENDENCY_SCAN_SCRIPT, false],
        [DEPENDENCY_POLICY_MODULE, false],
        [DEPENDENCY_WORKFLOW_FILE, false],
        [DEPENDENCY_POLICY_FILE, true]
      ])
      expect(files[0].content).toBe(readFileSync(dependencySecurityTemplatePath('script'), 'utf8'))
      expect(files[1].content).toBe(readFileSync(dependencySecurityTemplatePath('policyModule'), 'utf8'))
      expect(files[2].content).toBe(await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' }))
      expect(files[3].content).toBe(readFileSync(dependencySecurityTemplatePath('policy'), 'utf8'))
    })

    it('leave out the workflow when asked', async () => {
      const files = await renderDependencySecurityFiles({ mainBranch: 'main', workflow: false })
      expect(files.map((file) => file.path)).toEqual([DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_POLICY_FILE])
    })

    it('resolve the branches the one way: the workflow release branch, else the main branch, else main', () => {
      expect(resolveSecurityBranches({ mainBranch: 'main', workflow: { workingBranch: 'develop', releaseBranch: 'master' } })).toEqual({ mainBranch: 'master', workingBranch: 'develop' })
      expect(resolveSecurityBranches({ mainBranch: 'trunk', workflow: { workingBranch: 'next' } })).toEqual({ mainBranch: 'trunk', workingBranch: 'next' })
      expect(resolveSecurityBranches({})).toEqual({ mainBranch: 'main', workingBranch: undefined })
    })
  })

  describe('installDependencySecurity', () => {
    it('writes the scan, and the policy only when the project has none', async () => {
      await put(DEPENDENCY_POLICY_FILE, '{ "version": 1, "reviewed": [] }\n')
      await put(DEPENDENCY_SCAN_SCRIPT, 'old script\n')

      const written = await installDependencySecurity({ targetPath: dir, mainBranch: 'main' })

      expect(written).toEqual([DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_WORKFLOW_FILE])
      expect(await read(DEPENDENCY_SCAN_SCRIPT)).toBe(readFileSync(dependencySecurityTemplatePath('script'), 'utf8'))
      expect(await read(DEPENDENCY_POLICY_FILE)).toBe('{ "version": 1, "reviewed": [] }\n')
    })

    it('writes the policy of a project that has none, and no workflow when it is not wanted', async () => {
      const written = await installDependencySecurity({ targetPath: dir, mainBranch: 'main', workflow: false })
      expect(written).toEqual([DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_POLICY_FILE])
      expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(false)
    })

    it('says what a project holds of the scan', async () => {
      expect(await installedDependencySecurity(dir)).toBe(false)
      await installDependencySecurity({ targetPath: dir, mainBranch: 'main', workflow: false })
      expect(await installedDependencySecurity(dir)).toEqual({ workflow: false })
      await installDependencySecurity({ targetPath: dir, mainBranch: 'main' })
      expect(await installedDependencySecurity(dir)).toEqual({ workflow: true })
    })
  })

  describe('the harness', () => {
    it('tracks the script, its module and the workflow, and leaves the policy to the project', () => {
      for (const path of DEPENDENCY_SECURITY_TRACKED_PATHS) expect(isHarnessTrackedPath(path)).toBe(true)
      expect(DEPENDENCY_SECURITY_TRACKED_PATHS).toEqual([DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_WORKFLOW_FILE])
      expect(isHarnessTrackedPath(DEPENDENCY_POLICY_FILE)).toBe(false)
      expect(isHarnessTrackedPath('scripts/saasfoundry/impact-classifier.mjs')).toBe(false)
    })

    it('hashes what it tracks of the scan', async () => {
      await installDependencySecurity({ targetPath: dir, mainBranch: 'main' })
      const hashes = await computeHarnessFileHashes(dir)
      expect(Object.keys(hashes).sort()).toEqual([...DEPENDENCY_SECURITY_TRACKED_PATHS].sort())
      expect(hashes[DEPENDENCY_SCAN_SCRIPT]).toBe(hashFileContent(await read(DEPENDENCY_SCAN_SCRIPT)))
    })

    it('refuses to write through a link', async () => {
      await mkdir(join(dir, 'elsewhere'))
      await symlink(join(dir, 'elsewhere'), join(dir, 'security'))
      await expect(assertHarnessWritePathsSafe(dir)).rejects.toThrow('Unsafe harness path')
    })

    describe('installHarness', () => {
      const params = { projectName: 'acme', version: '1.4.0', mainBranch: 'main' }

      it('installs the scan in a project that has an npm lockfile, with the branches of its workflow', async () => {
        await put('package-lock.json', LOCK)

        await installHarness({ targetPath: dir, ...params, workflow: { tool: 'github-projects', workingBranch: 'develop' } })

        expect(existsSync(join(dir, DEPENDENCY_SCAN_SCRIPT))).toBe(true)
        expect(existsSync(join(dir, DEPENDENCY_POLICY_FILE))).toBe(true)
        expect(await read(DEPENDENCY_WORKFLOW_FILE)).toContain('branches: ["develop","main"]')
      })

      it('installs nothing in a project with no npm lockfile and no go.mod, and says why', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
        try {
          await installHarness({ targetPath: dir, ...params })

          for (const path of [DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_POLICY_FILE, DEPENDENCY_WORKFLOW_FILE]) expect(existsSync(join(dir, path))).toBe(false)
          // on stderr: a script that calls the installer reads its result on stdout
          expect(warnSpy.mock.calls.flat().join('\n')).toContain('Dependency security scan not installed: the project has no package-lock.json and no go.mod')
          expect(output()).not.toContain('Dependency security scan not installed')
        } finally {
          warnSpy.mockRestore()
        }
      })

      it('deposits what the caller says, whatever the directory holds', async () => {
        await installHarness({ targetPath: dir, ...params, dependencySecurity: { workflow: false } })
        expect(existsSync(join(dir, DEPENDENCY_SCAN_SCRIPT))).toBe(true)
        expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(false)

        const other = await mkdtemp(join(tmpdir(), 'sf-dependency-install-'))
        try {
          await mkdir(join(other, 'sub'), { recursive: true })
          await writeFile(join(other, 'package-lock.json'), LOCK)
          await installHarness({ targetPath: other, ...params, dependencySecurity: false })
          expect(existsSync(join(other, DEPENDENCY_SCAN_SCRIPT))).toBe(false)
        } finally {
          await rm(other, { recursive: true, force: true })
        }
      })
    })
  })

  describe('migration v5 → v6: add-dependency-security', () => {
    it('is the step that takes the harness to version 6', () => {
      expect(addDependencySecurity).toMatchObject({ from: 5, to: 6, name: 'add-dependency-security' })
    })

    it('installs the scan in a harness project that has an npm lockfile, and records the baselines of what it wrote', async () => {
      await put('package-lock.json', LOCK)
      const manifest = harnessManifest()

      const patch = await addDependencySecurity.up(dir, manifest)

      const files = await renderDependencySecurityFiles({ mainBranch: 'main', workingBranch: 'develop' })
      for (const file of files) expect(await read(file.path)).toBe(file.content)
      expect(patch).toEqual({ fileHashes: Object.fromEntries(files.map((file) => [file.path, hashFileContent(file.content)])) })
      expect(output()).toContain('Installed the dependency security scan')
    })

    it('writes what `sf new` writes, byte for byte', async () => {
      await put('package-lock.json', LOCK)
      const viaInstall = await mkdtemp(join(tmpdir(), 'sf-dependency-install-'))
      try {
        const manifest = harnessManifest({ mainBranch: 'master' })
        await installDependencySecurity({ targetPath: viaInstall, ...resolveSecurityBranches(manifest) })
        await addDependencySecurity.up(dir, manifest)
        for (const path of [...DEPENDENCY_SECURITY_TRACKED_PATHS, DEPENDENCY_POLICY_FILE]) expect(await read(path)).toBe(await readFile(join(viaInstall, path), 'utf8'))
      } finally {
        await rm(viaInstall, { recursive: true, force: true })
      }
    })

    it('leaves a generated project to the template refresh, which adds the same files from the builders', async () => {
      await put('package-lock.json', LOCK)
      expect(await addDependencySecurity.up(dir, scaffoldManifest())).toBeUndefined()
      expect(await addDependencySecurity.preview!(dir, scaffoldManifest())).toEqual([])
      expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(false)
    })

    it('installs nothing in a harness project with no npm lockfile and no go.mod, and says why', async () => {
      const patch = await addDependencySecurity.up(dir, harnessManifest())

      expect(patch).toBeUndefined()
      expect(existsSync(join(dir, DEPENDENCY_SCAN_SCRIPT))).toBe(false)
      expect(output()).toContain('Dependency security scan not installed: the project has no package-lock.json and no go.mod, so there is nothing for the scan to read.')
    })

    it('never rewrites the policy file of the project', async () => {
      await put('package-lock.json', LOCK)
      await put(DEPENDENCY_POLICY_FILE, '{"version":1,"reviewed":[]}\n')

      const patch = await addDependencySecurity.up(dir, harnessManifest())

      expect(await read(DEPENDENCY_POLICY_FILE)).toBe('{"version":1,"reviewed":[]}\n')
      expect(patch).toEqual({ fileHashes: expect.not.objectContaining({ [DEPENDENCY_POLICY_FILE]: expect.anything() }) })
    })

    it('keeps a file of that name the harness did not write, and proposes its own in a sidecar', async () => {
      await put('package-lock.json', LOCK)
      await put(DEPENDENCY_WORKFLOW_FILE, 'name: Our own scan\n')

      const patch = await addDependencySecurity.up(dir, harnessManifest())

      expect(await read(DEPENDENCY_WORKFLOW_FILE)).toBe('name: Our own scan\n')
      expect(await read(`${DEPENDENCY_WORKFLOW_FILE}.saasfoundry.new`)).toContain('name: Dependency security')
      expect(patch).toEqual({ fileHashes: expect.not.objectContaining({ [DEPENDENCY_WORKFLOW_FILE]: expect.anything() }) })
      expect(output()).toContain(`Kept ${DEPENDENCY_WORKFLOW_FILE}`)
    })

    it('updates in place a file of the harness the user has not edited, and keeps one they edited', async () => {
      await put('package-lock.json', LOCK)
      await put(DEPENDENCY_SCAN_SCRIPT, 'previous script\n')
      await put(DEPENDENCY_POLICY_MODULE, 'edited module\n')
      const manifest = harnessManifest({ fileHashes: { [DEPENDENCY_SCAN_SCRIPT]: hashFileContent('previous script\n'), [DEPENDENCY_POLICY_MODULE]: hashFileContent('module as deposited\n') } })

      await addDependencySecurity.up(dir, manifest)

      expect(await read(DEPENDENCY_SCAN_SCRIPT)).toBe(readFileSync(dependencySecurityTemplatePath('script'), 'utf8'))
      expect(await read(DEPENDENCY_POLICY_MODULE)).toBe('edited module\n')
      expect(await read(`${DEPENDENCY_POLICY_MODULE}.saasfoundry.new`)).toBe(readFileSync(dependencySecurityTemplatePath('policyModule'), 'utf8'))
    })

    it('is idempotent: a second run finds every file identical', async () => {
      await put('package-lock.json', LOCK)
      const first = await addDependencySecurity.up(dir, harnessManifest())
      logSpy.mockClear()

      const second = await addDependencySecurity.up(dir, harnessManifest({ fileHashes: (first as { fileHashes: Record<string, string> }).fileHashes }))

      expect(second).toEqual(first)
      expect(output()).not.toContain('Installed the dependency security scan')
      expect(existsSync(join(dir, `${DEPENDENCY_SCAN_SCRIPT}.saasfoundry.new`))).toBe(false)
    })

    it('previews what it would write, without writing', async () => {
      await put('package-lock.json', LOCK)
      await put(DEPENDENCY_WORKFLOW_FILE, 'name: Our own scan\n')

      const preview = await addDependencySecurity.preview!(dir, harnessManifest())

      expect(preview.map((entry) => [entry.action, entry.source])).toEqual([
        ['add', DEPENDENCY_SCAN_SCRIPT],
        ['add', DEPENDENCY_POLICY_MODULE],
        ['sidecar', DEPENDENCY_WORKFLOW_FILE],
        ['add', DEPENDENCY_POLICY_FILE]
      ])
      expect(preview[2].target).toBe(`${DEPENDENCY_WORKFLOW_FILE}.saasfoundry.new`)
      expect(existsSync(join(dir, DEPENDENCY_SCAN_SCRIPT))).toBe(false)
    })

    it('previews that a project with nothing to scan gets nothing, and why', async () => {
      const preview = await addDependencySecurity.preview!(dir, harnessManifest())
      expect(preview).toEqual([{ action: 'skip', source: DEPENDENCY_SCAN_SCRIPT, reason: expect.stringContaining('the project has no package-lock.json and no go.mod') }])
    })
  })
})
