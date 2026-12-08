import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  DEPENDENCY_POLICY_FILE,
  DEPENDENCY_SCAN_SCRIPT,
  DEPENDENCY_SECURITY_TRACKED_PATHS,
  DEPENDENCY_WORKFLOW_FILE,
  installDependencySecurity,
  missingDependencySecurityNotice,
  planDependencySecurity,
  renderDependencySecurityWorkflow
} from '../../../installers/dependency-security'
import {
  assertRemovable,
  clearScanChoice,
  depositChosenDependencySecurity,
  foundScanNotice,
  foundScans,
  harnessScanFiles,
  isPathOfRefusedScan,
  pendingScanQuestion,
  readScanChoice,
  refusedRoots,
  removableWorkflows,
  removeConfirmedFiles,
  rootScanGate,
  scanChoiceApplies,
  scanGate,
  scanPaths,
  setScanChoice
} from '../../../installers/dependency-security-choice'
import { detectWorkflowScans } from '../../../installers/dependency-scan-detection'
import type { SaaSFoundryManifest } from '../../../types'
import { hashFileContent } from '../../../utils'

// #1387 — one scan per project: the single rule "the harness writes its workflow only when no other scan is found", the choice the developer
// records once, and what a choice may remove.

const LOCK = JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' } } })
const AUDIT = 'name: Audit\non: [push]\njobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n'
const MIXED = 'name: CI\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run build\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit\n'

const harnessManifest = (overrides: Partial<SaaSFoundryManifest> = {}): SaaSFoundryManifest => ({
  version: '1.4.0',
  generatedAt: '2026-12-08T00:00:00Z',
  structure: 'cli',
  projectName: 'acme',
  mainBranch: 'master',
  modules: { harness: { version: 6, managed: true } },
  workflow: { tool: 'github-projects', workingBranch: 'develop', prTargetBranch: 'develop' },
  fileHashes: {},
  ...overrides
})

const choice = (scan: 'harness' | 'project') => ({ security: { choice: { scan, decidedAt: '2026-12-08T09:00:00.000Z' } } })

describe('one dependency scan per project (#1387)', () => {
  let dir: string

  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-scan-choice-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('the choice a manifest records', () => {
    it('reads a valid choice, and nothing from a shape it does not know', () => {
      expect(readScanChoice(harnessManifest(choice('project')))).toEqual({ scan: 'project', decidedAt: '2026-12-08T09:00:00.000Z' })
      expect(readScanChoice(harnessManifest())).toBeUndefined()
      expect(readScanChoice({ security: { choice: { scan: 'both', decidedAt: 'x' } } } as unknown as SaaSFoundryManifest)).toBeUndefined()
      expect(readScanChoice({ security: { choice: 'project' } } as unknown as SaaSFoundryManifest)).toBeUndefined()
      expect(readScanChoice({ security: { choice: ['project'] } } as unknown as SaaSFoundryManifest)).toBeUndefined()
    })

    it('records an answer with its date, and keeps the date when the same answer is recorded again', () => {
      const manifest = harnessManifest()
      const first = setScanChoice(manifest, 'project', new Date('2026-12-08T09:00:00Z'))
      expect(first).toEqual({ choice: { scan: 'project', decidedAt: '2026-12-08T09:00:00.000Z' }, changed: true })
      const again = setScanChoice(manifest, 'project', new Date('2026-12-09T09:00:00Z'))
      expect(again).toEqual({ choice: { scan: 'project', decidedAt: '2026-12-08T09:00:00.000Z' }, changed: false })
      expect(manifest.security?.choice?.decidedAt).toBe('2026-12-08T09:00:00.000Z')
    })

    it('changes the answer when the developer says the other one, and keeps the declaration beside it', () => {
      const manifest = harnessManifest({ security: { scan: { checks: ['Audit / deps'] }, choice: { scan: 'project', decidedAt: '2026-12-08T09:00:00.000Z' } } })
      expect(setScanChoice(manifest, 'harness', new Date('2026-12-09T09:00:00Z'))).toEqual({ choice: { scan: 'harness', decidedAt: '2026-12-09T09:00:00.000Z' }, changed: true })
      expect(manifest.security).toEqual({ scan: { checks: ['Audit / deps'] }, choice: { scan: 'harness', decidedAt: '2026-12-09T09:00:00.000Z' } })
    })

    it('clears the answer only, drops an empty security block, and says whether there was one', () => {
      const withScan = harnessManifest({ security: { scan: { checks: ['Audit / deps'] }, choice: { scan: 'project', decidedAt: 'x' } } })
      expect(clearScanChoice(withScan)).toBe(true)
      expect(withScan.security).toEqual({ scan: { checks: ['Audit / deps'] } })
      const only = harnessManifest(choice('harness'))
      expect(clearScanChoice(only)).toBe(true)
      expect(only.security).toBeUndefined()
      expect(clearScanChoice(only)).toBe(false)
    })

    it('applies to a harness project and to a generated one, not to a project with neither', () => {
      expect(scanChoiceApplies(harnessManifest())).toBe(true)
      expect(scanChoiceApplies(harnessManifest({ modules: undefined }))).toBe(false)
      const scaffold = harnessManifest({
        structure: 'monorepo',
        modules: { email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [] }
      })
      expect(scanChoiceApplies(scaffold)).toBe(true)
    })
  })

  describe('the gate', () => {
    it('lets the harness write its scan where no other scan is found', async () => {
      const gate = await scanGate(dir, harnessManifest())
      expect(gate.choice).toBeUndefined()
      expect(gate.roots).toEqual([{ dir: '.', label: 'the project', found: [], verdict: { deposit: true } }])
      expect(refusedRoots(gate)).toEqual([])
    })

    it('refuses a repository that already runs a scan, names it and the commands that decide, and records nothing', async () => {
      await put('.github/workflows/audit.yml', AUDIT)
      const gate = await scanGate(dir, harnessManifest())
      const [root] = gate.roots
      expect(root.reason).toBe('not-asked')
      expect(root.verdict.deposit).toBe(false)
      const reason = root.verdict.deposit ? '' : root.verdict.reason
      expect(reason).toContain('Audit / deps (.github/workflows/audit.yml, npm audit)')
      expect(reason).toContain('so a second one is not added')
      expect(reason).toContain('sf security scan keep')
      expect(reason).toContain('sf security scan replace')
      expect(refusedRoots(gate)).toEqual(['.'])
      expect(foundScans(gate)).toHaveLength(1)
    })

    it('refuses a repository whose manifest declares a scan, though no workflow of it runs one', async () => {
      const gate = await scanGate(dir, harnessManifest({ security: { scan: { checks: ['Scan dependencies'] } } }))
      expect(gate.roots[0].reason).toBe('not-asked')
      expect(gate.roots[0].found.map((scan) => scan.source)).toEqual(['declaration'])
    })

    it('does not take its own declaration for a scan of the project', async () => {
      const gate = await scanGate(dir, harnessManifest({ security: { scan: { checks: ['Dependency security / Dependency security'] } } }))
      expect(gate.roots[0].verdict).toEqual({ deposit: true })
    })

    it('refuses for good once the developer chose to keep their scan, and looks at nothing else', async () => {
      await put('.github/workflows/audit.yml', AUDIT)
      const gate = await scanGate(dir, harnessManifest(choice('project')))
      expect(gate.roots[0].reason).toBe('kept')
      expect(gate.roots[0].found).toEqual([])
      expect(gate.roots[0].verdict.deposit).toBe(false)
      // a project that kept its scan has none to find, even where the workflow is gone: the answer stands until it is cleared
      await rm(join(dir, '.github/workflows/audit.yml'))
      expect((await scanGate(dir, harnessManifest(choice('project')))).roots[0].verdict.deposit).toBe(false)
    })

    it('lets the harness write its scan once the developer replaced theirs and no workflow runs another', async () => {
      const manifest = harnessManifest({ security: { scan: { checks: ['Scan dependencies'] }, choice: { scan: 'harness', decidedAt: 'x' } } })
      // the declaration of the replaced scan does not hold the harness back: the harness's declaration follows
      expect((await scanGate(dir, manifest)).roots[0].verdict).toEqual({ deposit: true })
    })

    it('holds the harness back while a workflow still runs a scan it was asked to replace, and says to remove it', async () => {
      await put('.github/workflows/audit.yml', AUDIT)
      const gate = await scanGate(dir, harnessManifest(choice('harness')))
      expect(gate.roots[0].reason).toBe('replace-pending')
      const reason = gate.roots[0].verdict.deposit ? '' : gate.roots[0].verdict.reason
      expect(reason).toContain('Audit / deps')
      expect(reason).toContain('a workflow is never edited by the CLI')
    })

    it('reads each repository of a multirepo, and holds back only the one that runs a scan', async () => {
      await put('apps/acme-api/.github/workflows/audit.yml', AUDIT)
      const gate = await scanGate(dir, harnessManifest({ structure: 'multirepo' }))
      expect(gate.roots.map((root) => [root.dir, root.verdict.deposit])).toEqual([
        ['apps/acme-api', false],
        ['apps/acme-web', true]
      ])
      expect(refusedRoots(gate)).toEqual(['apps/acme-api'])
      const reason = gate.roots[0].verdict.deposit ? '' : gate.roots[0].verdict.reason
      expect(reason.startsWith('apps/acme-api: ')).toBe(true)
    })

    it('gives the verdict of the project root for a single repository', async () => {
      await put('.github/workflows/audit.yml', AUDIT)
      const root = await rootScanGate(dir, { structure: 'multirepo', projectName: 'acme' })
      expect(root.dir).toBe('.')
      expect(root.verdict.deposit).toBe(false)
    })

    it('is what plan and notice read: a refusing gate gives its reason, and the missing-scan notice stays quiet', async () => {
      await put('package-lock.json', LOCK)
      await put('.github/workflows/audit.yml', AUDIT)
      const gate = (await scanGate(dir, harnessManifest())).roots[0].verdict
      const plan = await planDependencySecurity(dir, gate)
      expect(plan.install).toBe(false)
      expect(!plan.install && plan.reason).toContain('sf security scan keep')
      expect(await missingDependencySecurityNotice(dir, gate)).toBeUndefined()
      // with no other scan, the notice names the command that adds the scan
      await rm(join(dir, '.github/workflows/audit.yml'))
      expect(await missingDependencySecurityNotice(dir, { deposit: true })).toContain('sf security scan replace')
    })
  })

  describe('the notice', () => {
    it('names what was found in each repository and the commands that decide, and none once a choice is recorded', async () => {
      await put('apps/acme-api/.github/workflows/audit.yml', AUDIT)
      const notice = foundScanNotice(await scanGate(dir, harnessManifest({ structure: 'multirepo' })))
      expect(notice).toContain('This project already has a dependency scan (apps/acme-api: Audit / deps')
      expect(notice).toContain('sf security scan keep')
      expect(foundScanNotice(await scanGate(dir, harnessManifest({ structure: 'multirepo', ...choice('project') })))).toBeUndefined()
      expect(foundScanNotice(await scanGate(dir, harnessManifest()))).toBeUndefined()
    })
  })

  describe('the question', () => {
    it('is asked of a project that has a scan to repeat: another scan is found, nobody said, and the harness has something to scan', async () => {
      await put('package-lock.json', LOCK)
      await put('.github/workflows/audit.yml', AUDIT)
      expect((await pendingScanQuestion(dir, harnessManifest())).map((scan) => scan.check)).toEqual(['Audit / deps'])
    })

    it('is not asked once the developer answered, whichever the answer', async () => {
      await put('package-lock.json', LOCK)
      await put('.github/workflows/audit.yml', AUDIT)
      expect(await pendingScanQuestion(dir, harnessManifest(choice('project')))).toEqual([])
      expect(await pendingScanQuestion(dir, harnessManifest(choice('harness')))).toEqual([])
    })

    it('is not asked when no other scan is found', async () => {
      await put('package-lock.json', LOCK)
      expect(await pendingScanQuestion(dir, harnessManifest())).toEqual([])
    })

    it('is not asked where the harness has no say: no lockfile to scan, and none of its own scan installed', async () => {
      await put('.github/workflows/audit.yml', AUDIT)
      expect(await pendingScanQuestion(dir, harnessManifest())).toEqual([])
    })

    it('is asked where the harness scan is installed, whatever the lockfile says', async () => {
      await put('.github/workflows/audit.yml', AUDIT)
      await put(DEPENDENCY_SCAN_SCRIPT, '// the scan\n')
      expect(await pendingScanQuestion(dir, harnessManifest())).toHaveLength(1)
    })
  })

  describe('the paths of the scan', () => {
    it('are the four the harness tracks and the policy file of the repository, project-relative', () => {
      expect(scanPaths('.')).toEqual([...DEPENDENCY_SECURITY_TRACKED_PATHS, DEPENDENCY_POLICY_FILE])
      expect(scanPaths('apps/acme-api')).toEqual([...DEPENDENCY_SECURITY_TRACKED_PATHS, DEPENDENCY_POLICY_FILE].map((path) => `apps/acme-api/${path}`))
    })

    it('belong to a refused scan only in the repositories refused', () => {
      expect(isPathOfRefusedScan(DEPENDENCY_WORKFLOW_FILE, ['.'])).toBe(true)
      expect(isPathOfRefusedScan(DEPENDENCY_POLICY_FILE, ['.'])).toBe(true)
      expect(isPathOfRefusedScan(DEPENDENCY_WORKFLOW_FILE, [])).toBe(false)
      expect(isPathOfRefusedScan(`apps/acme-api/${DEPENDENCY_WORKFLOW_FILE}`, ['apps/acme-api'])).toBe(true)
      expect(isPathOfRefusedScan(`apps/acme-web/${DEPENDENCY_WORKFLOW_FILE}`, ['apps/acme-api'])).toBe(false)
      expect(isPathOfRefusedScan('.github/workflows/ci.yml', ['.'])).toBe(false)
      expect(isPathOfRefusedScan(DEPENDENCY_WORKFLOW_FILE.replaceAll('/', '\\'), ['.'])).toBe(true)
    })
  })

  describe('installing the scan the developer chose', () => {
    const installedBy = (manifest: SaaSFoundryManifest) => depositChosenDependencySecurity(dir, manifest)

    it('writes nothing unless the developer chose the harness scan', async () => {
      await put('package-lock.json', LOCK)
      expect(await installedBy(harnessManifest())).toEqual({ roots: [], fileHashes: {} })
      expect(await installedBy(harnessManifest(choice('project')))).toEqual({ roots: [], fileHashes: {} })
      expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(false)
    })

    it('writes the scan, its workflow and its baselines, once nothing else runs a scan', async () => {
      await put('package-lock.json', LOCK)
      const result = await installedBy(harnessManifest(choice('harness')))
      expect(result.roots).toHaveLength(1)
      expect(result.roots[0].written).toEqual(expect.arrayContaining([DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_WORKFLOW_FILE]))
      expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(true)
      expect(Object.keys(result.fileHashes).sort()).toEqual([...DEPENDENCY_SECURITY_TRACKED_PATHS].sort())
      for (const [path, hash] of Object.entries(result.fileHashes)) expect(hash).toBe(hashFileContent(await readFile(join(dir, path))))
      // the policy file is the project's own: written, never a baseline
      expect(existsSync(join(dir, DEPENDENCY_POLICY_FILE))).toBe(true)
      expect(result.fileHashes[DEPENDENCY_POLICY_FILE]).toBeUndefined()
    })

    it('leaves a repository that already holds the scan as it is, so every update can call it', async () => {
      await put('package-lock.json', LOCK)
      await installedBy(harnessManifest(choice('harness')))
      const before = await readFile(join(dir, DEPENDENCY_WORKFLOW_FILE), 'utf8')
      expect(await installedBy(harnessManifest(choice('harness')))).toEqual({ roots: [], fileHashes: {} })
      expect(await readFile(join(dir, DEPENDENCY_WORKFLOW_FILE), 'utf8')).toBe(before)
    })

    it('writes nothing while another workflow runs a scan, and says why', async () => {
      await put('package-lock.json', LOCK)
      await put('.github/workflows/audit.yml', AUDIT)
      const result = await installedBy(harnessManifest(choice('harness')))
      expect(result.roots).toHaveLength(1)
      expect(result.roots[0].written).toEqual([])
      expect(result.roots[0].skipped).toContain('Audit / deps')
      expect(existsSync(join(dir, DEPENDENCY_WORKFLOW_FILE))).toBe(false)
    })

    it('writes nothing, and says why, where there is nothing to scan', async () => {
      const result = await installedBy(harnessManifest(choice('harness')))
      expect(result.roots[0].skipped).toContain('nothing for the scan to read')
    })

    it('writes where the project runs no scan, in a multirepo, and holds back where it does', async () => {
      await put('apps/acme-api/package-lock.json', LOCK)
      await put('apps/acme-web/package-lock.json', LOCK)
      await put('apps/acme-api/.github/workflows/audit.yml', AUDIT)
      const result = await installedBy(harnessManifest({ structure: 'multirepo', ...choice('harness') }))
      expect(result.roots.map((root) => [root.dir, root.written.length > 0, root.skipped !== undefined])).toEqual([
        ['apps/acme-api', false, true],
        ['apps/acme-web', true, false]
      ])
      expect(existsSync(join(dir, `apps/acme-web/${DEPENDENCY_WORKFLOW_FILE}`))).toBe(true)
      expect(Object.keys(result.fileHashes).every((path) => path.startsWith('apps/acme-web/'))).toBe(true)
    })

    it('keeps a file of that name the harness did not write, and leaves its version beside it', async () => {
      await put('package-lock.json', LOCK)
      await put(DEPENDENCY_WORKFLOW_FILE, 'name: Mine\non: [push]\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n')
      const result = await installedBy(harnessManifest(choice('harness')))
      expect(result.roots[0].sidecars).toContain(DEPENDENCY_WORKFLOW_FILE)
      expect(await readFile(join(dir, DEPENDENCY_WORKFLOW_FILE), 'utf8')).toContain('name: Mine')
      expect(existsSync(join(dir, `${DEPENDENCY_WORKFLOW_FILE}.saasfoundry.new`))).toBe(true)
    })
  })

  describe('what a choice may remove', () => {
    it('lists a workflow made of scan jobs only, once, and never a job of a mixed workflow or a declaration', async () => {
      await put('.github/workflows/audit.yml', AUDIT)
      await put('.github/workflows/ci.yml', MIXED)
      const found = foundScans(await scanGate(dir, harnessManifest({ security: { scan: { checks: ['Scan dependencies'] } } })))
      expect(removableWorkflows(found).map((scan) => scan.path)).toEqual(['.github/workflows/audit.yml'])
      expect(removableWorkflows([...found, ...found]).map((scan) => scan.path)).toEqual(['.github/workflows/audit.yml'])
    })

    it('refuses a removal that is not one the CLI lists, before touching anything', () => {
      expect(assertRemovable(['.github/workflows/audit.yml'], ['.github/workflows/audit.yml'])).toEqual(['.github/workflows/audit.yml'])
      expect(assertRemovable(['./.github/workflows/audit.yml', '.github/workflows/audit.yml'], ['.github/workflows/audit.yml'])).toEqual(['.github/workflows/audit.yml'])
      expect(() => assertRemovable(['.github/workflows/ci.yml'], ['.github/workflows/audit.yml'])).toThrow(
        /Cannot remove \.github\/workflows\/ci\.yml.*may remove here are \.github\/workflows\/audit\.yml.*never edited/
      )
      expect(() => assertRemovable(['package.json'], [])).toThrow(/there is no file the CLI may remove here/)
      expect(() => assertRemovable(['../outside.yml'], ['.github/workflows/audit.yml'])).toThrow(/Cannot remove/)
    })

    it('removes the files named, skips one already gone, and reports what it removed', async () => {
      await put('.github/workflows/audit.yml', AUDIT)
      expect(await removeConfirmedFiles(dir, ['.github/workflows/audit.yml', '.github/workflows/gone.yml'])).toEqual(['.github/workflows/audit.yml'])
      expect(existsSync(join(dir, '.github/workflows/audit.yml'))).toBe(false)
    })

    it("lists the harness's own scan files while they are the files it wrote, and names the edited ones apart", async () => {
      await put('package-lock.json', LOCK)
      const manifest = harnessManifest(choice('harness'))
      const deposited = await depositChosenDependencySecurity(dir, manifest)
      manifest.fileHashes = deposited.fileHashes
      expect((await harnessScanFiles(dir, manifest)).every((file) => file.unedited)).toBe(true)
      expect((await harnessScanFiles(dir, manifest)).map((file) => file.path).sort()).toEqual([...DEPENDENCY_SECURITY_TRACKED_PATHS].sort())
      const edited = `${await readFile(join(dir, DEPENDENCY_WORKFLOW_FILE), 'utf8')}# mine\n`
      await writeFile(join(dir, DEPENDENCY_WORKFLOW_FILE), edited)
      expect((await harnessScanFiles(dir, manifest)).filter((file) => !file.unedited).map((file) => file.path)).toEqual([DEPENDENCY_WORKFLOW_FILE])
    })

    it("never lists the policy file, which is the project's own, nor a file with no baseline", async () => {
      await put(DEPENDENCY_POLICY_FILE, '{}\n')
      await put(DEPENDENCY_WORKFLOW_FILE, await renderDependencySecurityWorkflow({ mainBranch: 'master' }))
      const files = await harnessScanFiles(dir, harnessManifest())
      expect(files).toEqual([{ path: DEPENDENCY_WORKFLOW_FILE, unedited: false }])
    })
  })

  it('does not count the harness workflow written by installDependencySecurity as another scan', async () => {
    await put('package-lock.json', LOCK)
    await installDependencySecurity({ targetPath: dir, mainBranch: 'master', workflow: true } as Parameters<typeof installDependencySecurity>[0])
    expect(await detectWorkflowScans(dir, '.')).toEqual([])
    expect((await scanGate(dir, harnessManifest())).roots[0].verdict).toEqual({ deposit: true })
  })
})
