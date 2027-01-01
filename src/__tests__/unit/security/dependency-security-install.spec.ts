import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  DEPENDENCY_POLICY_FILE,
  DEPENDENCY_POLICY_MODULE,
  DEPENDENCY_REPORT_SCHEMA,
  DEPENDENCY_SCAN_SCRIPT,
  DEPENDENCY_SECURITY_TRACKED_PATHS,
  DEPENDENCY_WORKFLOW_FILE,
  assertDependencySecurityWritePathsSafe,
  dependencySecurityTemplatePath,
  installDependencySecurity,
  installedDependencySecurity,
  missingDependencySecurityNotice,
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
    it('are the script, its policy module, the schema of its report, the workflow and the project-owned policy, byte for byte from the templates', async () => {
      const files = await renderDependencySecurityFiles({ mainBranch: 'master', workingBranch: 'develop' })

      expect(files.map((file) => [file.path, file.userOwned])).toEqual([
        [DEPENDENCY_SCAN_SCRIPT, false],
        [DEPENDENCY_POLICY_MODULE, false],
        [DEPENDENCY_REPORT_SCHEMA, false],
        [DEPENDENCY_WORKFLOW_FILE, false],
        [DEPENDENCY_POLICY_FILE, true]
      ])
      expect(files[0].content).toBe(readFileSync(dependencySecurityTemplatePath('script'), 'utf8'))
      expect(files[1].content).toBe(readFileSync(dependencySecurityTemplatePath('policyModule'), 'utf8'))
      expect(files[2].content).toBe(readFileSync(dependencySecurityTemplatePath('reportSchema'), 'utf8'))
      expect(files[3].content).toBe(await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' }))
      expect(files[4].content).toBe(readFileSync(dependencySecurityTemplatePath('policy'), 'utf8'))
    })

    it('leave out the workflow when asked', async () => {
      const files = await renderDependencySecurityFiles({ mainBranch: 'main', workflow: false })
      expect(files.map((file) => file.path)).toEqual([DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_REPORT_SCHEMA, DEPENDENCY_POLICY_FILE])
    })

    it('resolve the branches the one way: the workflow release branch, else the main branch, else main, and the lines the branch patterns name', () => {
      const lineBranches = ['rc-*', 'milestone/**', 'stream/**']
      expect(resolveSecurityBranches({ mainBranch: 'main', workflow: { workingBranch: 'develop', releaseBranch: 'master' } })).toEqual({ mainBranch: 'master', workingBranch: 'develop', lineBranches })
      expect(resolveSecurityBranches({ mainBranch: 'trunk', workflow: { workingBranch: 'next' } })).toEqual({ mainBranch: 'trunk', workingBranch: 'next', lineBranches })
      expect(resolveSecurityBranches({})).toEqual({ mainBranch: 'main', workingBranch: undefined, lineBranches })
      expect(resolveSecurityBranches({ mainBranch: 'main', workflow: { branchNaming: { milestone: 'lines/{version}' } } }).lineBranches).toEqual(['rc-*', 'lines/**', 'stream/**'])
    })
  })

  describe('installDependencySecurity', () => {
    it('writes the scan, and never replaces a file the project already has: its own policy, and a script or workflow of the same name', async () => {
      await put(DEPENDENCY_POLICY_FILE, '{ "version": 1, "reviewed": [] }\n')
      await put(DEPENDENCY_SCAN_SCRIPT, 'a script of our own\n')

      const { written, sidecars } = await installDependencySecurity({ targetPath: dir, mainBranch: 'main' })

      expect(written).toEqual([DEPENDENCY_POLICY_MODULE, DEPENDENCY_REPORT_SCHEMA, DEPENDENCY_WORKFLOW_FILE])
      expect(sidecars).toEqual([DEPENDENCY_SCAN_SCRIPT])
      expect(await read(DEPENDENCY_SCAN_SCRIPT)).toBe('a script of our own\n')
      expect(await read(`${DEPENDENCY_SCAN_SCRIPT}.saasfoundry.new`)).toBe(readFileSync(dependencySecurityTemplatePath('script'), 'utf8'))
      expect(await read(DEPENDENCY_POLICY_FILE)).toBe('{ "version": 1, "reviewed": [] }\n')
      expect(existsSync(join(dir, `${DEPENDENCY_POLICY_FILE}.saasfoundry.new`))).toBe(false)
    })

    it('leaves a file that is already the CLI one alone, without a sidecar', async () => {
      await installDependencySecurity({ targetPath: dir, mainBranch: 'main' })
      const second = await installDependencySecurity({ targetPath: dir, mainBranch: 'main' })
      expect(second).toEqual({ written: [], sidecars: [] })
    })

    it('writes the policy of a project that has none, and no workflow when it is not wanted', async () => {
      const { written } = await installDependencySecurity({ targetPath: dir, mainBranch: 'main', workflow: false })
      expect(written).toEqual([DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_REPORT_SCHEMA, DEPENDENCY_POLICY_FILE])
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

  describe('the notice of a project that had nothing to scan', () => {
    it('is given when a lockfile or a go.mod has appeared since, and the scan is absent', async () => {
      await put('package-lock.json', LOCK)
      await put('services/api/go.mod', 'module api\n')

      const notice = await missingDependencySecurityNotice(dir)

      expect(notice).toContain('This project now has an npm lockfile and a go.mod to scan but carries no dependency security scan')
      expect(notice).toContain('guide/dependency-security')
      // the fact and the guide only: no instruction to edit the manifest by hand or to roll a module version back
      expect(notice).not.toMatch(/\.saasfoundry\.json|modules\.harness|version/)
    })

    it.each<[string, () => Promise<unknown>]>([
      ['nothing to scan yet', () => rm(join(dir, 'package-lock.json'))],
      ['the scan', () => installDependencySecurity({ targetPath: dir, mainBranch: 'main' })],
      ['a policy of its own, without the script', () => put(DEPENDENCY_POLICY_FILE, '{"version":1}\n')]
    ])('is not given to a project that has %s', async (_name, setup) => {
      await put('package-lock.json', LOCK)
      await setup()

      expect(await missingDependencySecurityNotice(dir)).toBeUndefined()
    })
  })

  describe('the harness', () => {
    it('tracks the script, its module, the schema of its report and the workflow, and leaves the policy to the project', () => {
      for (const path of DEPENDENCY_SECURITY_TRACKED_PATHS) expect(isHarnessTrackedPath(path)).toBe(true)
      expect(DEPENDENCY_SECURITY_TRACKED_PATHS).toEqual([DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_REPORT_SCHEMA, DEPENDENCY_WORKFLOW_FILE])
      expect(isHarnessTrackedPath(DEPENDENCY_POLICY_FILE)).toBe(false)
      expect(isHarnessTrackedPath('scripts/saasfoundry/impact-classifier.mjs')).toBe(false)
    })

    it('hashes what it tracks of the scan', async () => {
      await installDependencySecurity({ targetPath: dir, mainBranch: 'main' })
      const hashes = await computeHarnessFileHashes(dir)
      expect(Object.keys(hashes).sort()).toEqual([...DEPENDENCY_SECURITY_TRACKED_PATHS].sort())
      expect(hashes[DEPENDENCY_SCAN_SCRIPT]).toBe(hashFileContent(await read(DEPENDENCY_SCAN_SCRIPT)))
    })

    it('refuses to write the scan through a link, and only the scan', async () => {
      await mkdir(join(dir, 'elsewhere'))
      await symlink(join(dir, 'elsewhere'), join(dir, 'security'))
      await expect(assertDependencySecurityWritePathsSafe(dir)).rejects.toThrow('Unsafe harness path')
      await expect(assertDependencySecurityWritePathsSafe(await mkdtemp(join(tmpdir(), 'sf-dependency-clean-')))).resolves.toBeUndefined()
      // a link at `scripts/` or `security/` must not stop the rest of the harness from being installed or refreshed
      await expect(assertHarnessWritePathsSafe(dir)).resolves.toBeUndefined()
    })

    it('does not write the scan through a link at scripts/, but installs the rest of the harness of a project with nothing to scan', async () => {
      await mkdir(join(dir, 'elsewhere'))
      await symlink(join(dir, 'elsewhere'), join(dir, 'scripts'))
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
      const withScan = await mkdtemp(join(tmpdir(), 'sf-dependency-link-'))
      try {
        await installHarness({ targetPath: dir, projectName: 'acme', version: '1.4.0', mainBranch: 'main' })
        expect(existsSync(join(dir, '.claude/skills/sf-git-commit/SKILL.md'))).toBe(true)

        // the same link, in a project that has something to scan: the scan is what is refused, and nothing is written through the link
        await mkdir(join(withScan, 'elsewhere'))
        await symlink(join(withScan, 'elsewhere'), join(withScan, 'scripts'))
        await writeFile(join(withScan, 'package-lock.json'), LOCK)
        await expect(installHarness({ targetPath: withScan, projectName: 'acme', version: '1.4.0', mainBranch: 'main' })).rejects.toThrow('Unsafe harness path')
        expect(existsSync(join(withScan, 'elsewhere/saasfoundry'))).toBe(false)
      } finally {
        warnSpy.mockRestore()
        await rm(withScan, { recursive: true, force: true })
      }
    })

    describe('installHarness', () => {
      const params = { projectName: 'acme', version: '1.4.0', mainBranch: 'main' }

      it('installs the scan in a project that has an npm lockfile, with the branches of its workflow', async () => {
        await put('package-lock.json', LOCK)

        await installHarness({ targetPath: dir, ...params, workflow: { tool: 'github-projects', workingBranch: 'develop' } })

        expect(existsSync(join(dir, DEPENDENCY_SCAN_SCRIPT))).toBe(true)
        expect(existsSync(join(dir, DEPENDENCY_POLICY_FILE))).toBe(true)
        expect(await read(DEPENDENCY_WORKFLOW_FILE)).toContain('branches: ["develop","main","rc-*","milestone/**","stream/**"]')
      })

      it('installs nothing in a project with no npm lockfile and no go.mod, and says why', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
        try {
          await installHarness({ targetPath: dir, ...params })

          for (const path of [DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_REPORT_SCHEMA, DEPENDENCY_POLICY_FILE, DEPENDENCY_WORKFLOW_FILE])
            expect(existsSync(join(dir, path))).toBe(false)
          // on stderr: a script that calls the installer reads its result on stdout
          expect(warnSpy.mock.calls.flat().join('\n')).toContain('Dependency security scan not installed: the project has no package-lock.json and no go.mod')
          expect(output()).not.toContain('Dependency security scan not installed')
        } finally {
          warnSpy.mockRestore()
        }
      })

      // #1387 — one scan per project: a repository that already runs a dependency scan gets none beside it
      describe('in a project that already runs a scan (#1387)', () => {
        const AUDIT = 'name: Audit\non: [push]\njobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n'
        let warnSpy: jest.SpyInstance
        const warned = () => warnSpy.mock.calls.flat().join('\n')
        const scanFiles = [DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_REPORT_SCHEMA, DEPENDENCY_POLICY_FILE, DEPENDENCY_WORKFLOW_FILE]

        beforeEach(async () => {
          warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
          await put('package-lock.json', LOCK)
        })
        afterEach(() => warnSpy.mockRestore())

        it('installs no second scan, and names the one it found and the commands that decide', async () => {
          await put('.github/workflows/audit.yml', AUDIT)
          await installHarness({ targetPath: dir, ...params })
          for (const path of scanFiles) expect(existsSync(join(dir, path))).toBe(false)
          expect(warned()).toContain('Audit / deps (.github/workflows/audit.yml, npm audit)')
          expect(warned()).toContain('sf security scan keep')
          expect(warned()).toContain('sf security scan replace')
          expect(await read('.github/workflows/audit.yml')).toBe(AUDIT)
        })

        it('installs no second scan beside a scan the manifest declares', async () => {
          await installHarness({ targetPath: dir, ...params, security: { scan: { checks: ['Scan dependencies'] } } })
          for (const path of scanFiles) expect(existsSync(join(dir, path))).toBe(false)
          expect(warned()).toContain('Scan dependencies')
        })

        it('installs none when the developer chose to keep their scan, even when the workflow is gone', async () => {
          await installHarness({ targetPath: dir, ...params, security: { choice: { scan: 'project', decidedAt: '2026-12-08T09:00:00.000Z' } } })
          for (const path of scanFiles) expect(existsSync(join(dir, path))).toBe(false)
          expect(warned()).toContain('the developer chose to keep the project')
        })

        it('installs the scan when the developer replaced theirs and no workflow runs another', async () => {
          await installHarness({ targetPath: dir, ...params, security: { scan: { checks: ['Scan dependencies'] }, choice: { scan: 'harness', decidedAt: '2026-12-08T09:00:00.000Z' } } })
          expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(true)
        })

        it('installs none while a workflow still runs the scan the developer replaced', async () => {
          await put('.github/workflows/audit.yml', AUDIT)
          await installHarness({ targetPath: dir, ...params, security: { choice: { scan: 'harness', decidedAt: '2026-12-08T09:00:00.000Z' } } })
          expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(false)
          expect(warned()).toContain('still runs one')
        })

        it('never lets the harness workflow count as another scan: a second install changes nothing', async () => {
          await installHarness({ targetPath: dir, ...params })
          const first = await read(DEPENDENCY_WORKFLOW_FILE)
          await installHarness({ targetPath: dir, ...params })
          expect(await read(DEPENDENCY_WORKFLOW_FILE)).toBe(first)
        })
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
      // a baseline for the files the refresh follows, none for the policy file, which is the project's own
      expect(patch).toEqual({
        fileHashes: Object.fromEntries(files.filter((file) => !file.userOwned).map((file) => [file.path, hashFileContent(file.content)]))
      })
      expect(Object.keys((patch as { fileHashes: Record<string, string> }).fileHashes)).not.toContain(DEPENDENCY_POLICY_FILE)
      expect(output()).toContain('Installed the dependency security scan')
    })

    it('stops at a link in the way of its files, before writing anything, and leaves a project without the scan alone', async () => {
      await put('package-lock.json', LOCK)
      await mkdir(join(dir, 'elsewhere'))
      await symlink(join(dir, 'elsewhere'), join(dir, 'security'))

      await expect(addDependencySecurity.up(dir, harnessManifest())).rejects.toThrow('Unsafe harness path')

      expect(existsSync(join(dir, DEPENDENCY_SCAN_SCRIPT))).toBe(false)
      expect(existsSync(join(dir, 'elsewhere/dependencies.json'))).toBe(false)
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
        ['add', DEPENDENCY_REPORT_SCHEMA],
        ['sidecar', DEPENDENCY_WORKFLOW_FILE],
        ['add', DEPENDENCY_POLICY_FILE]
      ])
      expect(preview[3].target).toBe(`${DEPENDENCY_WORKFLOW_FILE}.saasfoundry.new`)
      expect(existsSync(join(dir, DEPENDENCY_SCAN_SCRIPT))).toBe(false)
    })

    it('previews that a project with nothing to scan gets nothing, and why', async () => {
      const preview = await addDependencySecurity.preview!(dir, harnessManifest())
      expect(preview).toEqual([{ action: 'skip', source: DEPENDENCY_SCAN_SCRIPT, reason: expect.stringContaining('the project has no package-lock.json and no go.mod') }])
    })

    // #1387 — a project that already runs a dependency scan keeps it: the migration writes no second one, with or without a recorded choice
    describe('in a project that already runs a scan (#1387)', () => {
      const AUDIT = 'name: Audit\non: [push]\njobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n'
      const scanFiles = [DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_REPORT_SCHEMA, DEPENDENCY_POLICY_FILE, DEPENDENCY_WORKFLOW_FILE]
      const decided = (scan: 'harness' | 'project') => ({ security: { choice: { scan, decidedAt: '2026-12-08T09:00:00.000Z' } } })

      beforeEach(async () => {
        await put('package-lock.json', LOCK)
      })

      it('previews a skip that names the scan and the commands that decide, and writes nothing', async () => {
        await put('.github/workflows/audit.yml', AUDIT)
        const preview = await addDependencySecurity.preview!(dir, harnessManifest())
        expect(preview).toEqual([{ action: 'skip', source: DEPENDENCY_SCAN_SCRIPT, reason: expect.stringContaining('Audit / deps (.github/workflows/audit.yml, npm audit)') }])
        expect(preview[0].reason).toContain('sf security scan keep')
        for (const path of scanFiles) expect(existsSync(join(dir, path))).toBe(false)
      })

      it('installs nothing, says which scan it found, and leaves the workflow as it is', async () => {
        await put('.github/workflows/audit.yml', AUDIT)
        const patch = await addDependencySecurity.up(dir, harnessManifest())
        expect(patch).toBeUndefined()
        for (const path of scanFiles) expect(existsSync(join(dir, path))).toBe(false)
        expect(output()).toContain('Dependency security scan not installed: the project already has a dependency scan (Audit / deps')
        expect(await read('.github/workflows/audit.yml')).toBe(AUDIT)
      })

      it('installs nothing beside a scan the manifest declares', async () => {
        const manifest = harnessManifest({ security: { scan: { checks: ['Scan dependencies'] } } })
        expect(await addDependencySecurity.up(dir, manifest)).toBeUndefined()
        for (const path of scanFiles) expect(existsSync(join(dir, path))).toBe(false)
      })

      it('installs nothing for a developer who chose to keep their scan, and says that is why', async () => {
        const preview = await addDependencySecurity.preview!(dir, harnessManifest(decided('project')))
        expect(preview).toEqual([{ action: 'skip', source: DEPENDENCY_SCAN_SCRIPT, reason: expect.stringContaining('the developer chose to keep the project') }])
        expect(await addDependencySecurity.up(dir, harnessManifest(decided('project')))).toBeUndefined()
        for (const path of scanFiles) expect(existsSync(join(dir, path))).toBe(false)
      })

      it('installs the scan for a developer who replaced theirs, once no workflow runs another', async () => {
        await put('.github/workflows/audit.yml', AUDIT)
        const waiting = await addDependencySecurity.preview!(dir, harnessManifest(decided('harness')))
        expect(waiting).toEqual([{ action: 'skip', source: DEPENDENCY_SCAN_SCRIPT, reason: expect.stringContaining('still runs one') }])
        await rm(join(dir, '.github/workflows/audit.yml'))
        const patch = await addDependencySecurity.up(dir, harnessManifest(decided('harness')))
        expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(true)
        expect(patch).toMatchObject({ fileHashes: expect.objectContaining({ [DEPENDENCY_WORKFLOW_FILE]: expect.any(String) }) })
      })
    })
  })
})
