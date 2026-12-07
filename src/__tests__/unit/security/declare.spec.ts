import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import inquirer from 'inquirer'

jest.mock('inquirer')

import { DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_WORKFLOW_FILE, renderDependencySecurityWorkflow } from '../../../installers/dependency-security'
import { declareNotices, declareProjectScan, promptMoltenChoice, reconcileRepository, type MoltenChoiceContext, type MoltenChoicePrompt } from '../../../security/declare'
import { declarationProblems, harnessScanDeclaration, type DependencyScanDeclaration } from '../../../security/scan-declaration'
import type { SaaSFoundryManifest } from '../../../types'

const other: DependencyScanDeclaration = { checks: ['Scan dependencies'], report: { artifact: 'scan-*', format: 'osv' } }

const manifestOf = (overrides: Partial<SaaSFoundryManifest> = {}): SaaSFoundryManifest => ({
  version: '1.4.0',
  generatedAt: '2026-12-07T00:00:00Z',
  structure: 'cli',
  projectName: 'acme',
  ...overrides
})

describe('declaring the scan where tools read it (#1386)', () => {
  let root: string
  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  const read = (path: string) => readFile(join(root, path), 'utf8')
  const installScan = async (repo = '.') => {
    await put(join(repo, DEPENDENCY_SCAN_SCRIPT), '// the scan\n')
    await put(join(repo, DEPENDENCY_WORKFLOW_FILE), await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' }))
  }
  const molten = (repo = '.') => join(repo, '.molten', 'project.json')
  const putMolten = (project: unknown, repo = '.') => put(molten(repo), `${JSON.stringify(project, null, 2)}\n`)
  const securityOf = async (repo = '.') => JSON.parse(await read(molten(repo))).ci?.security
  const choosing = (choice: 'replace' | 'adopt' | 'leave'): jest.MockedFunction<MoltenChoicePrompt> => jest.fn<ReturnType<MoltenChoicePrompt>, Parameters<MoltenChoicePrompt>>(async () => choice)

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-declare-'))
  })
  afterEach(async () => rm(root, { recursive: true, force: true }))

  const reconcile = (options: Partial<Parameters<typeof reconcileRepository>[0]> = {}) =>
    reconcileRepository({ repoDir: root, dir: '.', label: 'the project', mode: 'apply', interactive: false, ...options })

  describe('one repository', () => {
    it('declares nothing where the harness scan is not installed and the manifest holds no declaration', async () => {
      await putMolten({ name: 'demo' })
      const before = await read(molten())
      const result = await reconcile()
      expect(result).toMatchObject({ installed: false, scan: undefined, manifestChanged: false, molten: { state: 'not-declared' }, moltenWritten: false })
      expect(await read(molten())).toBe(before)
    })

    it('declares the harness scan in the manifest, and creates no .molten/project.json', async () => {
      await installScan()
      const result = await reconcile()
      expect(result).toMatchObject({ installed: true, scan: harnessScanDeclaration(), manifestChanged: true, molten: { state: 'no-file' }, moltenWritten: false })
      await expect(read(molten())).rejects.toThrow()
    })

    it('adds ci.security to a .molten/project.json that has none', async () => {
      await installScan()
      await putMolten({ name: 'demo', ci: { jobs: [{ name: 'unit', run: 'npm test' }] } })
      const result = await reconcile()
      expect(result).toMatchObject({ manifestChanged: true, molten: { state: 'added' }, moltenWritten: true })
      expect(await securityOf()).toEqual(harnessScanDeclaration())
    })

    it('leaves the file byte for byte when it already declares the same scan, spelled another way', async () => {
      await installScan()
      await putMolten({
        ci: {
          security: {
            checks: ['dependency  SECURITY / Dependency security'],
            report: { artifact: 'dependency-security-*', format: 'moltenterm' },
            dependencyfiles: ['scripts/saasfoundry/dependency-*.cjs', 'security/dependencies.json']
          }
        }
      })
      const before = await read(molten())
      const result = await reconcile()
      expect(result).toMatchObject({ manifestChanged: true, molten: { state: 'same' }, moltenWritten: false })
      expect(await read(molten())).toBe(before)
    })

    describe('a ci.security that differs (AC-3)', () => {
      beforeEach(async () => {
        await installScan()
        await putMolten({ ci: { security: other } })
      })

      it('is never overwritten silently: without a choice nothing is written, in the manifest or in the file', async () => {
        const before = await read(molten())
        const result = await reconcile()
        expect(result).toMatchObject({ scan: undefined, manifestChanged: false, moltenWritten: false })
        expect(result.molten).toMatchObject({ state: 'differs', existing: other, proposed: harnessScanDeclaration() })
        expect(await read(molten())).toBe(before)
      })

      it('is put to the developer when the run is interactive, with both declarations', async () => {
        const prompt = choosing('leave')
        await reconcile({ interactive: true, prompt })
        expect(prompt).toHaveBeenCalledTimes(1)
        const context = prompt.mock.calls[0][0] as MoltenChoiceContext
        expect(context).toMatchObject({ repository: 'the project', existing: other, existingDeclaration: other, proposed: harnessScanDeclaration(), canAdopt: true })
      })

      it('is replaced when the developer chooses replace, and only then', async () => {
        const result = await reconcile({ interactive: true, prompt: choosing('replace') })
        expect(result).toMatchObject({ scan: harnessScanDeclaration(), manifestChanged: true, molten: { state: 'replaced' }, moltenWritten: true })
        expect(await securityOf()).toEqual(harnessScanDeclaration())
      })

      it('is adopted into the manifest when the developer chooses adopt, and the file is not touched', async () => {
        const before = await read(molten())
        const result = await reconcile({ interactive: true, prompt: choosing('adopt') })
        expect(result).toMatchObject({ scan: other, manifestChanged: true, molten: { state: 'adopted' }, moltenWritten: false })
        expect(await read(molten())).toBe(before)
      })

      it('leaves both as they are when the developer chooses leave: the manifest keeps the harness`s, the file its own', async () => {
        const before = await read(molten())
        const result = await reconcile({ interactive: true, prompt: choosing('leave') })
        expect(result).toMatchObject({ scan: harnessScanDeclaration(), manifestChanged: true, molten: { state: 'left' }, moltenWritten: false })
        expect(await read(molten())).toBe(before)
      })

      it('takes the choice from the caller without asking (sf security declare --molten)', async () => {
        const prompt = choosing('leave')
        const result = await reconcile({ interactive: true, prompt, choice: 'replace' })
        expect(prompt).not.toHaveBeenCalled()
        expect(result.molten.state).toBe('replaced')
      })

      it('is never asked on a dry run, and nothing is written', async () => {
        const prompt = choosing('replace')
        const before = await read(molten())
        const result = await reconcile({ interactive: true, prompt, mode: 'dry-run' })
        expect(prompt).not.toHaveBeenCalled()
        expect(result.molten.state).toBe('differs')
        expect(await read(molten())).toBe(before)
      })

      it('reports what a dry run would do with an explicit choice, and writes nothing', async () => {
        const before = await read(molten())
        const result = await reconcile({ mode: 'dry-run', choice: 'replace' })
        expect(result).toMatchObject({ molten: { state: 'replaced' }, moltenWritten: true })
        expect(await read(molten())).toBe(before)
      })
    })

    it('cannot adopt a declaration MoltenTerm would reject, or one that is not a declaration', async () => {
      await installScan()
      const unusable = { checks: ['Scan'], dependencyfiles: ['a['] }
      await putMolten({ ci: { security: unusable } })
      const prompt = choosing('leave')
      await reconcile({ interactive: true, prompt })
      expect((prompt.mock.calls[0][0] as MoltenChoiceContext).canAdopt).toBe(false)

      const refused = await reconcile({ choice: 'adopt' })
      expect(refused).toMatchObject({ manifestChanged: false, molten: { state: 'differs' } })
      expect(refused.molten.state === 'differs' ? refused.molten.reason : '').toContain('cannot be adopted')

      await putMolten({ ci: { security: 'yes please' } })
      const text = await reconcile({ choice: 'adopt' })
      expect(text.molten.state === 'differs' ? text.molten.reason : '').toContain('it is not a declaration')
    })

    it('replaces a ci.security that is not a declaration when the developer chooses replace', async () => {
      await installScan()
      await putMolten({ ci: { security: ['x'] } })
      const result = await reconcile({ choice: 'replace' })
      expect(result.molten.state).toBe('replaced')
      expect(await securityOf()).toEqual(harnessScanDeclaration())
    })

    it('never overwrites a security.scan the manifest holds: it is what the file is brought to', async () => {
      await putMolten({ name: 'demo' })
      const result = await reconcile({ current: other })
      expect(result).toMatchObject({ installed: false, scan: other, manifestChanged: false, molten: { state: 'added' } })
      expect(await securityOf()).toEqual(other)
    })

    it('keeps a kept scan over the harness one even when the harness scan is installed', async () => {
      await installScan()
      const result = await reconcile({ current: other })
      expect(result.scan).toEqual(other)
      expect(result.manifestChanged).toBe(false)
    })

    it('writes nothing to the file when the manifest holds a declaration MoltenTerm would reject, and says why', async () => {
      await putMolten({ name: 'demo' })
      const before = await read(molten())
      const result = await reconcile({ current: { checks: [] } })
      expect(result.molten).toEqual({ state: 'invalid', problems: ['checks must name at least one check'] })
      expect(result.moltenWritten).toBe(false)
      expect(await read(molten())).toBe(before)
    })

    it('reports a file it cannot read, leaves it, and still declares the scan in the manifest', async () => {
      await installScan()
      await put(molten(), '{ nope')
      const result = await reconcile()
      expect(result).toMatchObject({ manifestChanged: true, molten: { state: 'unreadable' }, moltenWritten: false })
      expect(await read(molten())).toBe('{ nope')
    })

    it('is idempotent: a second run changes nothing', async () => {
      await installScan()
      await putMolten({ name: 'demo' })
      const first = await reconcile()
      expect(first.manifestChanged).toBe(true)
      const written = await read(molten())
      const second = await reconcile({ current: first.scan })
      expect(second).toMatchObject({ manifestChanged: false, molten: { state: 'same' }, moltenWritten: false })
      expect(await read(molten())).toBe(written)
    })

    it('declares only what MoltenTerm accepts, for the harness scan too', () => {
      expect(declarationProblems(harnessScanDeclaration())).toEqual([])
    })
  })

  describe('a project', () => {
    const declare = (manifest: SaaSFoundryManifest, options: Partial<Parameters<typeof declareProjectScan>[0]> = {}) =>
      declareProjectScan({ projectRoot: root, manifest, mode: 'apply', interactive: false, ...options })

    it('records the scan of a monorepo or harness project in its manifest, once', async () => {
      await installScan()
      const manifest = manifestOf({ structure: 'monorepo' })
      const first = await declare(manifest)
      expect(first).toMatchObject({ manifestChanged: true, repositoryManifests: [], moltenFiles: [] })
      expect(manifest.security).toEqual({ scan: harnessScanDeclaration() })
      expect((await declare(manifest)).manifestChanged).toBe(false)
    })

    it('leaves the manifest as it is when there is nothing to scan', async () => {
      const manifest = manifestOf()
      const result = await declare(manifest)
      expect(result.manifestChanged).toBe(false)
      expect(manifest.security).toBeUndefined()
    })

    it('keeps the other keys of a security block it adds the scan to', async () => {
      await installScan()
      const manifest = manifestOf({ security: { extra: true } as never })
      await declare(manifest)
      expect(manifest.security).toEqual({ extra: true, scan: harnessScanDeclaration() })
    })

    describe('a multirepo', () => {
      const multirepo = () => manifestOf({ structure: 'multirepo', projectName: 'acme' })
      const repos = ['apps/acme-api', 'apps/acme-web']
      const childManifest = (repo: string, extra: object = {}) =>
        put(
          join(repo, '.saasfoundry.json'),
          `${JSON.stringify({ version: '1.4.0', structure: 'cli', projectName: repo.split('/')[1], projection: { kind: 'multirepo-child', rootProjectName: 'acme', app: 'api' }, ...extra }, null, 2)}`
        )

      it('declares in each repository`s own manifest and .molten/project.json, and in the root manifest the repositories are projected from', async () => {
        for (const repo of repos) {
          await installScan(repo)
          await childManifest(repo)
        }
        await putMolten({ name: 'api' }, repos[0])
        const manifest = multirepo()
        const result = await declare(manifest)
        expect(result.manifestChanged).toBe(true)
        expect(manifest.security?.scan).toEqual(harnessScanDeclaration())
        expect(result.repositoryManifests).toEqual(repos.map((repo) => `${repo}/.saasfoundry.json`))
        expect(result.moltenFiles).toEqual([`${repos[0]}/.molten/project.json`])
        for (const repo of repos) expect(JSON.parse(await read(join(repo, '.saasfoundry.json'))).security).toEqual({ scan: harnessScanDeclaration() })
        expect(await securityOf(repos[0])).toEqual(harnessScanDeclaration())
        // The root of a multirepo is no repository: nothing is created there
        await expect(read(molten())).rejects.toThrow()
      })

      it('keeps the layout of a repository manifest, trailing newline included', async () => {
        await installScan(repos[0])
        await childManifest(repos[0])
        const before = await read(join(repos[0], '.saasfoundry.json'))
        await declare(multirepo())
        const after = await read(join(repos[0], '.saasfoundry.json'))
        expect(before.endsWith('\n')).toBe(false)
        expect(after.endsWith('\n')).toBe(false)
        expect(after.startsWith('{\n  "version": "1.4.0"')).toBe(true)
      })

      it('records the scan in the root manifest before the repositories have manifests (sf new projects them afterwards)', async () => {
        for (const repo of repos) await installScan(repo)
        const manifest = multirepo()
        const result = await declare(manifest)
        expect(manifest.security?.scan).toEqual(harnessScanDeclaration())
        expect(result.repositoryManifests).toEqual([])
      })

      it('does not record the root declaration while a repository waits for a choice, and still declares the others', async () => {
        for (const repo of repos) {
          await installScan(repo)
          await childManifest(repo)
        }
        await putMolten({ ci: { security: other } }, repos[0])
        const manifest = multirepo()
        const result = await declare(manifest)
        expect(manifest.security).toBeUndefined()
        expect(result.repositories.map((repository) => repository.molten.state)).toEqual(['differs', 'no-file'])
        expect(JSON.parse(await read(join(repos[1], '.saasfoundry.json'))).security).toEqual({ scan: harnessScanDeclaration() })
        expect(JSON.parse(await read(join(repos[0], '.saasfoundry.json'))).security).toBeUndefined()
        expect(await securityOf(repos[0])).toEqual(other)
      })

      it('asks per repository, and a repository can adopt what the other replaces', async () => {
        for (const repo of repos) {
          await installScan(repo)
          await childManifest(repo)
          await putMolten({ ci: { security: other } }, repo)
        }
        const prompt = jest.fn(async (context: MoltenChoiceContext) => (context.repository === repos[0] ? ('adopt' as const) : ('replace' as const)))
        await declare(multirepo(), { interactive: true, prompt })
        expect(prompt.mock.calls.map(([context]) => context.repository)).toEqual(repos)
        expect(JSON.parse(await read(join(repos[0], '.saasfoundry.json'))).security.scan).toEqual(other)
        expect(await securityOf(repos[0])).toEqual(other)
        expect(JSON.parse(await read(join(repos[1], '.saasfoundry.json'))).security.scan).toEqual(harnessScanDeclaration())
        expect(await securityOf(repos[1])).toEqual(harnessScanDeclaration())
      })

      it('lists what it would write on a dry run and writes nothing', async () => {
        for (const repo of repos) {
          await installScan(repo)
          await childManifest(repo)
          await putMolten({ name: 'x' }, repo)
        }
        const before = await Promise.all(repos.flatMap((repo) => [read(join(repo, '.saasfoundry.json')), read(molten(repo))]))
        const manifest = multirepo()
        const result = await declare(manifest, { mode: 'dry-run' })
        expect(result.repositoryManifests).toHaveLength(2)
        expect(result.moltenFiles).toHaveLength(2)
        expect(await Promise.all(repos.flatMap((repo) => [read(join(repo, '.saasfoundry.json')), read(molten(repo))]))).toEqual(before)
      })
    })
  })

  describe('what it says', () => {
    const project = (molten: Parameters<typeof declareNotices>[0]['repositories'][number]['molten'], dir = '.') => ({
      repositories: [{ dir, label: dir === '.' ? 'the project' : dir, installed: true, manifestChanged: false, molten, moltenWritten: false }],
      manifestChanged: false,
      repositoryManifests: [],
      moltenFiles: []
    })

    it.each([
      ['added', { state: 'added' as const }, 'info', 'Declared the dependency scan in .molten/project.json'],
      ['replaced', { state: 'replaced' as const }, 'info', 'Replaced ci.security of .molten/project.json'],
      ['adopted', { state: 'adopted' as const }, 'info', 'Recorded ci.security of .molten/project.json as security.scan'],
      ['left', { state: 'left' as const }, 'warn', 'both were left as they are'],
      ['unreadable', { state: 'unreadable' as const, message: '.molten/project.json: nope' }, 'warn', '.molten/project.json: nope: it was not touched'],
      ['invalid', { state: 'invalid' as const, problems: ['checks must name at least one check'] }, 'warn', 'is not a declaration MoltenTerm accepts (checks must name at least one check)']
    ])('says %s', (_case, outcome, level, text) => {
      const [notice] = declareNotices(project(outcome), { mode: 'apply' })
      expect(notice.level).toBe(level)
      expect(notice.text).toContain(text)
    })

    it('says what a dry run would do in the conditional', () => {
      expect(declareNotices(project({ state: 'added' }), { mode: 'dry-run' })[0].text).toContain('Would declare')
      expect(declareNotices(project({ state: 'replaced' }), { mode: 'dry-run' })[0].text).toContain('Would replace')
    })

    it('shows both declarations and the command when they differ', () => {
      const [notice] = declareNotices(project({ state: 'differs', existing: other, existingDeclaration: other, proposed: harnessScanDeclaration() }), { mode: 'apply' })
      expect(notice.level).toBe('warn')
      expect(notice.text).toContain('Nothing was written')
      expect(notice.text).toContain('checks: Scan dependencies')
      expect(notice.text).toContain('checks: Dependency security / Dependency security')
      expect(notice.text).toContain('sf security declare --molten <replace|adopt|leave>')
    })

    it('says nothing of a file that is the same, absent or not there', () => {
      for (const state of ['same', 'no-file', 'not-declared'] as const) expect(declareNotices(project({ state }), { mode: 'apply' })).toEqual([])
    })

    it('names the repository of a multirepo', () => {
      const [notice] = declareNotices(project({ state: 'added' }, 'apps/acme-api'), { mode: 'apply' })
      expect(notice.text).toContain('apps/acme-api: Declared')
      expect(notice.text).toContain('apps/acme-api/.molten/project.json')
    })
  })

  describe('the question', () => {
    const prompt = inquirer.prompt as unknown as jest.Mock
    let logSpy: jest.SpyInstance
    beforeEach(() => {
      prompt.mockReset()
      logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => logSpy.mockRestore())

    const context = (canAdopt: boolean): MoltenChoiceContext => ({ repository: 'the project', existing: other, existingDeclaration: other, proposed: harnessScanDeclaration(), canAdopt })

    it('offers replace, adopt and leave, shows both declarations, and returns the choice', async () => {
      prompt.mockResolvedValue({ choice: 'adopt' })
      expect(await promptMoltenChoice(context(true))).toBe('adopt')
      const [questions] = prompt.mock.calls[0]
      expect(questions[0].choices.map((choice: { value: string }) => choice.value)).toEqual(['replace', 'adopt', 'leave'])
      expect(questions[0].default).toBe('leave')
      const shown = logSpy.mock.calls.flat().join('\n')
      expect(shown).toContain('checks: Scan dependencies')
      expect(shown).toContain('checks: Dependency security / Dependency security')
    })

    it('does not offer to adopt a declaration the manifest could not hold', async () => {
      prompt.mockResolvedValue({ choice: 'leave' })
      await promptMoltenChoice(context(false))
      expect(prompt.mock.calls[0][0][0].choices.map((choice: { value: string }) => choice.value)).toEqual(['replace', 'leave'])
    })
  })
})
